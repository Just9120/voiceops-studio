"""Real, synthetic media must be validated before any provider part is yielded."""
from io import BytesIO
import shutil
import subprocess
import sys
from pathlib import Path
import wave

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/studio-api"))
from studio_api.media_preparation import MediaPreparationError, prepare_elevenlabs_media_parts


@pytest.fixture
def media_tools():
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("Real FFmpeg/ffprobe profile is unavailable locally")


def prepare(path, mime_type):
    data = path.read_bytes()
    return prepare_elevenlabs_media_parts(stream=BytesIO(data), original_filename=path.name,
        mime_type=mime_type, byte_count=len(data), max_output_bytes=1024 * 1024)


def wav(path):
    with wave.open(str(path), "wb") as output:
        output.setnchannels(1); output.setsampwidth(2); output.setframerate(8000)
        output.writeframes(b"\0\0" * 8000)


def test_real_audio_is_accepted_with_actual_container_and_full_decode(tmp_path, media_tools):
    path = tmp_path / "synthetic.wav"
    wav(path)
    with prepare(path, "audio/wav") as result:
        assert len(result.parts) == 1
        assert result.duration_seconds == pytest.approx(1)
        assert result.parts[0].stream.read() == path.read_bytes()


def test_mislabeled_container_is_rejected_before_provider_yield(tmp_path, media_tools):
    path = tmp_path / "synthetic.mp3"
    wav(path)
    with pytest.raises(MediaPreparationError, match="media_preparation_failed"):
        with prepare(path, "audio/mpeg"):
            pytest.fail("Mislabeled media must never reach STT")


def test_video_only_mp4_is_rejected_even_with_audio_mime(tmp_path, media_tools):
    path = tmp_path / "video-only.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:d=1",
        "-an", "-c:v", "mpeg4", str(path)], check=True, capture_output=True, timeout=30)
    with pytest.raises(MediaPreparationError, match="media_preparation_failed"):
        with prepare(path, "audio/mp4"):
            pytest.fail("A video-only container must never reach STT")


def test_truncated_wav_fails_full_integrity_before_provider_yield(tmp_path, media_tools):
    path = tmp_path / "truncated.wav"
    wav(path)
    data = path.read_bytes()
    path.write_bytes(data[:-7001])
    with pytest.raises(MediaPreparationError, match="media_preparation_failed"):
        with prepare(path, "audio/wav"):
            pytest.fail("Incomplete PCM frame must never reach STT")


def synthetic_video(path, *, audio_codec="aac", audio_rate=48000):
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:r=24:d=2",
        "-f", "lavfi", "-i", f"sine=frequency=523:sample_rate={audio_rate}:duration=2",
        "-c:v", "mpeg4", "-c:a", audio_codec, "-ac", "1", str(path),
    ], check=True, capture_output=True, timeout=30)


def pcm_bytes(path):
    return subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-map", "0:a:0", "-f", "s16le", "-",
    ], check=True, capture_output=True, timeout=30).stdout


def test_mp4_aac_reaches_stt_audio_only_without_changing_samples(tmp_path, media_tools):
    from studio_api.audio_preparation import probe_media

    video = tmp_path / "video.mp4"
    synthetic_video(video)
    extracted = tmp_path / "transmit.m4a"
    commands = []
    def runner(command, **kwargs):
        commands.append(command)
        return subprocess.run(command, **kwargs)
    data = video.read_bytes()
    with prepare_elevenlabs_media_parts(stream=BytesIO(data), original_filename=video.name,
            mime_type="video/mp4", byte_count=len(data), max_output_bytes=1024 * 1024, runner=runner) as batch:
        assert len(batch.parts) == 1
        part = batch.parts[0]
        assert part.mime_type == "audio/mp4"
        assert part.filename.endswith(".m4a")
        extracted.write_bytes(part.stream.read())
    assert any("-c:a" in call and call[call.index("-c:a")+1] == "copy" for call in commands)
    assert not any("-c:a" in call and call[call.index("-c:a")+1] == "aac" for call in commands)
    output = probe_media(extracted)
    assert not output.has_video
    assert output.duration_seconds == pytest.approx(2, abs=0.005)
    assert pcm_bytes(extracted) == pcm_bytes(video)


@pytest.mark.parametrize("suffix,mime_type", [("mp4", "video/mp4"), ("mkv", "video/x-matroska")])
def test_long_aac_video_remuxes_once_from_owned_file(tmp_path, media_tools, monkeypatch, suffix, mime_type):
    from studio_api import media_preparation as media

    source = tmp_path / "materialized.media"
    container = "mp4" if suffix == "mp4" else "matroska"
    audio_input = ["-f", "lavfi", "-i", "sine=frequency=523:sample_rate=8000:duration=1321.088"]
    audio_codec = ["-c:a", "aac", "-b:a", "16k"]
    if suffix == "mkv":
        # Mux a complete AAC packet stream without container timing corrections
        # that would make the selected audio incompatible with an M4A remux.
        encoded_audio = tmp_path / "packets.aac"
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", *audio_input, *audio_codec, str(encoded_audio),
        ], check=True, capture_output=True, timeout=30)
        audio_input, audio_codec = ["-i", str(encoded_audio)], ["-c:a", "copy"]
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=16x16:r=1:d=1321",
        *audio_input, "-c:v", "mpeg4", *audio_codec, "-f", container, str(source),
    ], check=True, capture_output=True, timeout=30)
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    calls = []

    def runner(command, **kwargs):
        calls.append(command)
        return subprocess.run(command, **kwargs)

    def unexpected_copy(*args, **kwargs):
        pytest.fail("owned input and remuxed output already have local paths")

    monkeypatch.setattr(media, "_copy_input", unexpected_copy)
    with source.open("rb") as stream, prepare_elevenlabs_media_parts(
        stream=stream, source_path=source, original_filename=f"long.{suffix}", mime_type=mime_type,
        byte_count=source.stat().st_size, max_output_bytes=16 * 1024 * 1024,
        prefer_whole_recording=True, runner=runner, temporary_directory=str(scratch),
    ) as batch:
        assert len(batch.parts) == 1 and batch.duration_seconds > 1320 and batch.split_reason is None
        part = batch.parts[0]
        assert part.audio_extracted and part.stream_copied and part.mime_type == "audio/mp4"
        assert part.stream.read(4)
    remuxes = [call for call in calls if call[-1].endswith("prepared-audio.m4a") and call[0] == "ffmpeg"]
    assert len(remuxes) == 1 and remuxes[0][remuxes[0].index("-c:a") + 1] == "copy"
    assert list(scratch.iterdir()) == [] and source.is_file()


def test_video_incompatible_with_elevenlabs_copy_still_uses_aac(tmp_path, media_tools):
    video = tmp_path / "video.mkv"
    synthetic_video(video, audio_codec="flac")
    commands = []
    def runner(command, **kwargs):
        commands.append(command)
        return subprocess.run(command, **kwargs)
    data = video.read_bytes()
    with prepare_elevenlabs_media_parts(stream=BytesIO(data), original_filename=video.name,
            mime_type="video/x-matroska", byte_count=len(data), max_output_bytes=1024 * 1024, runner=runner) as batch:
        assert len(batch.parts) == 1 and batch.parts[0].stream.read()
    assert any("-c:a" in call and call[call.index("-c:a")+1] == "aac" for call in commands)


def test_aac_mkv_with_remux_clock_difference_uses_one_fallback_encode(tmp_path, media_tools):
    source = tmp_path / "encoder-delay.mkv"
    synthetic_video(source, audio_rate=8000)
    calls = []

    def runner(command, **kwargs):
        calls.append(command)
        return subprocess.run(command, **kwargs)

    with source.open("rb") as stream, prepare_elevenlabs_media_parts(
        stream=stream, source_path=source, original_filename=source.name, mime_type="video/x-matroska",
        byte_count=source.stat().st_size, max_output_bytes=1024 * 1024,
        prefer_whole_recording=True, runner=runner,
    ) as batch:
        assert len(batch.parts) == 1 and not batch.parts[0].stream_copied
    tracks = [call for call in calls if call[-1].endswith("prepared-audio.m4a") and call[0] == "ffmpeg"]
    # FFmpeg versions expose encoder delay either at probe time or after remux.
    # Both paths must produce exactly one encode, never a second lossy pass.
    codecs = [call[call.index("-c:a") + 1] for call in tracks]
    assert codecs in (["aac"], ["copy", "aac"])


@pytest.mark.parametrize("provider,codec,rate,extension,mime", [
    ("mistral", "flac", 48000, "flac", "audio/flac"),
    ("gemini", "flac", 48000, "flac", "audio/flac"),
])
def test_provider_preparation_remuxes_supported_first_video_track(tmp_path, media_tools, provider, codec, rate, extension, mime):
    from studio_api.audio_preparation import probe_media
    from studio_api.media_preparation import prepare_yandex_media_file
    from studio_api.provider_media import whole_file_preparer

    video = tmp_path / "video.mkv"
    synthetic_video(video, audio_codec=codec, audio_rate=rate)
    data = video.read_bytes()
    output = tmp_path / f"transmit.{extension}"
    calls = []
    def runner(command, **kwargs):
        calls.append(command)
        return subprocess.run(command, **kwargs)
    prepare_media = prepare_yandex_media_file if provider == "yandex" else whole_file_preparer(provider)
    with prepare_media(stream=BytesIO(data), original_filename=video.name,
            mime_type="video/x-matroska", byte_count=len(data), max_output_bytes=1024 * 1024, runner=runner) as batch:
        assert len(batch.parts) == 1 and batch.parts[0].mime_type == mime
        output.write_bytes(batch.parts[0].stream.read())
    assert any("-c:a" in call and call[call.index("-c:a")+1] == "copy" for call in calls)
    assert not probe_media(output).has_video
    assert pcm_bytes(output) == pcm_bytes(video)


@pytest.mark.parametrize("provider,codec,rate", [("yandex", "libopus", 48000), ("tbank", "libmp3lame", 16000)])
def test_provider_uses_conversion_when_remux_changes_edge_samples(tmp_path, media_tools, provider, codec, rate):
    from studio_api.media_preparation import prepare_yandex_media_file
    from studio_api.provider_media import whole_file_preparer

    video = tmp_path / "video.mkv"
    synthetic_video(video, audio_codec=codec, audio_rate=rate)
    data = video.read_bytes()
    calls = []
    def runner(command, **kwargs):
        calls.append(command)
        return subprocess.run(command, **kwargs)
    prepare_media = prepare_yandex_media_file if provider == "yandex" else whole_file_preparer(provider)
    with prepare_media(stream=BytesIO(data), original_filename=video.name,
            mime_type="video/x-matroska", byte_count=len(data), max_output_bytes=1024 * 1024, runner=runner) as batch:
        assert len(batch.parts) == 1
        result = Path(batch.parts[0].filename).suffix
        output = tmp_path / f"out{result}"
        output.write_bytes(batch.parts[0].stream.read())
    # FFmpeg versions can differ in how much skip/discard metadata is preserved.
    # A remux may be selected only if the prepared bytes decode identically.
    conversion = any("-c:a" in call and call[call.index("-c:a")+1] == codec for call in calls)
    if not conversion:
        assert any("pcm_f64le" in call for call in calls)
        assert pcm_bytes(output) == pcm_bytes(video)


def test_audio_preparation_rerenders_new_audio_identity_and_preserves_legacy_video_identity(tmp_path, media_tools):
    from types import SimpleNamespace
    from studio_api.audio_preparation import normalize_options, probe_media
    from studio_api.audio_preparation_service import serialize_options
    from studio_api.audio_result_rendering import render_audio_result
    from studio_api.models import AudioPreparationStatus

    video = tmp_path / "video.mp4"
    synthetic_video(video)
    source = SimpleNamespace(source_created_at=None, mime_type="video/mp4", prepared_audio_context_json=None)
    job = SimpleNamespace(
        recipe_version=2, status=AudioPreparationStatus.processing, project_id="demo", title="Demo",
        output_filename=None, output_mime_type=None, total_input_duration_ms=2000,
        estimated_output_duration_ms=2000, inputs=[SimpleNamespace(source=source)],
        options_json=serialize_options(normalize_options({"preset": "processing_only", "output_format": "copy"})),
    )
    db = SimpleNamespace(get=lambda *_: SimpleNamespace(title="Demo"))
    settings = SimpleNamespace(source_max_upload_bytes=1024 * 1024)
    def run_render(runner=None):
        return render_audio_result(
            db, job=job, root=tmp_path, paths=[video], probes=[probe_media(video)], settings=settings, runner=runner,
        )
    first = run_render()
    assert first.filename.endswith(".m4a")
    assert first.mime_type == "audio/mp4"
    assert pcm_bytes(first.path) == pcm_bytes(video)
    job.status = AudioPreparationStatus.completed
    job.output_filename, job.output_mime_type = first.filename, first.mime_type
    second = run_render()
    assert second.sha256_checksum == first.sha256_checksum
    assert second.timeline_json == first.timeline_json

    job.output_filename, job.output_mime_type = "existing.mp4", "video/mp4"
    commands = []
    def legacy_runner(command, **kwargs):
        commands.append(command)
        if command[0] == "ffmpeg" and "concat" in command:
            # FFmpeg's concat demuxer treats a literal # in the Windows
            # sandbox path as a URL fragment. Keep its manifest relative.
            command = list(command)
            input_index = command.index("-i") + 1
            command[input_index] = Path(command[input_index]).name
        return subprocess.run(command, cwd=tmp_path, **kwargs)
    legacy = run_render(legacy_runner)
    assert legacy.filename.endswith(".mp4")
    assert legacy.mime_type == "video/mp4"
    assert commands[0][commands[0].index("-f")+1] == "concat"
    # Compare with the original concat recipe. Its muxer may preserve AAC
    # priming differently from the direct remux chosen for new results.
    assert run_render(legacy_runner).sha256_checksum == legacy.sha256_checksum


def test_video_copy_keeps_digest_when_worker_measures_ffmpeg_progress(tmp_path, media_tools):
    from studio_api.preparation_control import preparation_control
    video = tmp_path / "video.mp4"
    synthetic_video(video)
    output = tmp_path / "output.m4a"
    with preparation_control(lambda: None), prepare(video, "video/mp4") as batch:
        output.write_bytes(batch.parts[0].stream.read())
    assert pcm_bytes(output) == pcm_bytes(video)
