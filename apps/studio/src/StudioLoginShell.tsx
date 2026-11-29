import type { ReactNode } from "react";

export function StudioLoginShell({ children }: { children: ReactNode }) {
  return <main className="studio-login">
    <header className="studio-login-top">
      <img src="/icons/voiceops-brand.svg" width="32" height="32" alt="" />
      <strong>VoiceOps Studio</strong>
      <span className="app-personal-badge">Личный аккаунт</span>
    </header>
    <div className="studio-login-workspace">{children}</div>
  </main>;
}
