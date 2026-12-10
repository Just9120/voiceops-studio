import type { ReactNode } from "react";

export function StudioLoginShell({ children, showAccountBadge = true }: { children: ReactNode; showAccountBadge?: boolean }) {
  return <main className="studio-login">
    <header className="studio-login-top">
      <img src="/icons/voiceops-brand.svg" width="32" height="32" alt="" />
      <strong>VoiceOps Studio</strong>
      {showAccountBadge && <span className="app-personal-badge">Личный аккаунт</span>}
    </header>
    <div className="studio-login-workspace">{children}</div>
  </main>;
}
