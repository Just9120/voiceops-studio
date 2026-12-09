import type { SettingsSection } from "./platformRouting";
import { readStudioThemePreference } from "./theme";

const themeNames = { system: "Системная", light: "Светлая", dark: "Тёмная", oled: "OLED" } as const;

const settingsGroups = [
  {
    title: "Основное",
    items: [
      { section: "appearance", name: "Оформление", detail: "" },
      { section: "account", name: "Аккаунт и безопасность", detail: "Пароль, 2FA и сессии" },
      { section: "connections", name: "Подключения", detail: "Облачные диски и провайдеры распознавания" },
      { section: "notifications", name: "Уведомления", detail: "Доставка в Telegram" },
    ],
  },
  {
    title: "Управление",
    items: [
      { section: "files", name: "Хранилище", detail: "Сроки хранения и очистка" },
      { section: "diagnostics", name: "Поддержка", detail: "Диагностика и состояние системы" },
      { section: "devices", name: "Windows Companion", detail: "Связанные компьютеры и модели" },
    ],
  },
] as const;

export function SettingsLanding({
  onSelect,
  onBack,
}: {
  onSelect: (section: SettingsSection) => void;
  onBack: () => void;
}) {
  const theme = readStudioThemePreference();
  return (
    <section className="settings-landing">
      <header className="workspace-heading">
        <h1 className="page-title">Настройки</h1>
        <p>Управляйте подключениями, внешним видом и данными.</p>
      </header>
      <div className="settings-landing-grid">
        {settingsGroups.map(({ title, items }) => (
          <section className="card settings-landing-panel" key={title} aria-label={title}>
            <h2>{title}</h2>
            {items.map(({ section, name, detail }) => (
              <button className="settings-landing-entry" type="button" key={section}
                aria-label={name} onClick={() => onSelect(section)}>
                <strong>{name}</strong>
                <small>{detail || themeNames[theme]}</small>
              </button>
            ))}
          </section>
        ))}
      </div>
      <footer className="workspace-action-bar">
        <button type="button" onClick={onBack}>К обзору</button>
      </footer>
    </section>
  );
}
