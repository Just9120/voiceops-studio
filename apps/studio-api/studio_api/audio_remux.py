"""Choose a verified audio-only container without changing the selected stream."""
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

from .audio_preparation import AudioPreparationError, AudioPreparationReason, AudioProbe, probe_media, verify_media_integrity
from .stage_timings import stage_interval

# Encoder delay and muxer rounding may change the advertised duration slightly.
TIMELINE_TOLERANCE_SECONDS = 0.005


@dataclass(frozen=True)
class AudioTrackFormat:
    codec: str
    extension: str
    mime_type: str
    containers: frozenset[str]


_TRACKS = {track.codec: track for track in (
    AudioTrackFormat("aac", "m4a", "audio/mp4", frozenset({"mov", "mp4", "m4a"})),
    AudioTrackFormat("mp3", "mp3", "audio/mpeg", frozenset({"mp3"})),
    AudioTrackFormat("opus", "ogg", "audio/ogg", frozenset({"ogg"})),
    AudioTrackFormat("vorbis", "ogg", "audio/ogg", frozenset({"ogg"})),
    AudioTrackFormat("flac", "flac", "audio/flac", frozenset({"flac"})),
)}


def audio_track_format(probe: AudioProbe, *, provider: str | None = None) -> AudioTrackFormat | None:
    if not probe.has_video or probe.start_seconds is None or abs(probe.start_seconds) > TIMELINE_TOLERANCE_SECONDS:
        return None
    if provider == "elevenlabs" and probe.codec_name != "aac":
        return None
    if provider == "yandex" and (probe.codec_name, probe.channels, probe.sample_rate) != ("opus", 1, 48000):
        return None
    if provider == "tbank" and (probe.codec_name, probe.channels, probe.sample_rate) != ("mp3", 1, 16000):
        return None
    if provider in ("mistral", "gemini") and probe.codec_name != "flac":
        return None
    return _TRACKS.get(probe.codec_name)


def audio_copy_command(source: Path, target: Path, max_bytes: int) -> list[str]:
    # The cap is a hard disk bound. Validation below rejects capped output.
    return [
        "ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-xerror", "-y",
        "-i", str(source), "-map", "0:a:0", "-vn", "-sn", "-dn", "-c:a", "copy",
        "-fs", str(max_bytes), str(target),
    ]


def verify_remuxed_track(original: AudioProbe, output: AudioProbe, track: AudioTrackFormat) -> None:
    if (
        output.has_video
        or output.start_seconds is None
        or original.start_seconds is None
        or abs(output.start_seconds - original.start_seconds) > TIMELINE_TOLERANCE_SECONDS
        or abs(output.duration_seconds - original.duration_seconds) > TIMELINE_TOLERANCE_SECONDS
        or (output.codec_name, output.sample_rate, output.channels, output.channel_layout)
        != (original.codec_name, original.sample_rate, original.channels, original.channel_layout)
        or not track.containers.intersection(output.format_name.split(","))
    ):
        raise AudioPreparationError(AudioPreparationReason.copy_incompatible)


@stage_interval("audio_extract")
def remux_audio_track(source, target, *, original, track, max_bytes, runner, timeout):
    runner(audio_copy_command(source, target, max_bytes), check=True, capture_output=True, timeout=timeout)
    size = target.stat().st_size
    if size <= 0 or size >= max_bytes:
        raise AudioPreparationError(AudioPreparationReason.output_too_large)
    output = probe_media(target, runner=runner)
    verify_remuxed_track(original, output, track)
    verify_copy_identity(source, target, original=original, output=output, runner=runner, timeout=timeout)
    return size


def _audio_digest(path, encoder, *, scratch_root, runner, timeout):
    # The Worker reserves stdout for FFmpeg progress. Use a small file in its
    # existing scratch scope to keep cancellation and watchdog checks active.
    with TemporaryDirectory(prefix="studio-track-digest-", dir=scratch_root) as scratch:
        target = Path(scratch) / "digest.txt"
        runner([
            "ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-xerror",
            "-i", str(path), "-map", "0:a:0", "-c:a", encoder, "-f", "hash", "-hash", "sha256", str(target),
        ], check=True, capture_output=True, timeout=timeout)
        digest = target.read_text(encoding="ascii").strip()
    if not digest.startswith("SHA256=") or len(digest) != 71:
        raise AudioPreparationError(AudioPreparationReason.copy_incompatible)
    return digest


def verify_copy_identity(source, target, *, original, output, runner, timeout):
    # MP4 to M4A retains the AAC packet framing and edit-list clock. Check
    # packet identity cheaply and still decode the result to verify integrity.
    # Changing container families can alter encoder-delay handling. In that
    # case compare decoded samples, including any discarded edge samples.
    mp4 = _TRACKS["aac"].containers
    packet_copy = original.codec_name == "aac" and all(
        mp4.intersection(probe.format_name.split(",")) for probe in (original, output)
    )
    encoder = "copy" if packet_copy else "pcm_f64le"
    if _audio_digest(source, encoder, scratch_root=target.parent, runner=runner, timeout=timeout) != _audio_digest(
        target, encoder, scratch_root=target.parent, runner=runner, timeout=timeout,
    ):
        raise AudioPreparationError(AudioPreparationReason.copy_incompatible)
    if packet_copy:
        verify_media_integrity(target, runner=runner)
