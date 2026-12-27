import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1440,height:900}]) {
  test(`public information works without login or API at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    const apiRequests: string[] = [];
    await page.route('**/api/**', route => {
      apiRequests.push(route.request().url());
      return route.abort();
    });
    for (const [path, heading] of [
      ['/about.html', 'О VoiceOps Studio'],
      ['/privacy.html', 'Обработка данных'],
      ['/terms.html', 'Правила использования'],
    ]) {
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      await expect(page.getByRole('heading', {name: heading, exact:true})).toBeVisible();
      await expect(page.getByRole('navigation', {name:'Информация о приложении'})).toBeVisible();
      await expect(page.getByRole('link', {name:'Войти в Studio', exact:true}).first()).toHaveAttribute('href','/');
      await noHorizontalOverflow(page);
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', {name:'К содержанию'})).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('main')).toBeFocused();
      await page.getByRole('contentinfo').scrollIntoViewIfNeeded();
      if (path === '/about.html') await page.screenshot({path:`../../.tmp/rebrand-public-${viewport.width}.png`,fullPage:true});
      await page.reload();
      await expect(page.getByRole('heading', {name: heading, exact:true})).toBeVisible();
    }
    await page.getByRole('navigation').getByRole('link', {name:'О приложении', exact:true}).click();
    await expect(page).toHaveURL(/\/about\.html$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/terms\.html/);
    expect(apiRequests).toEqual([]);
  });
}

function luminance(rgb: string) {
  const channels = rgb.match(/\d+/g)!.slice(0, 3).map(value => {
    const channel = Number(value) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(first: string, second: string) {
  const colors = [luminance(first), luminance(second)];
  return (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05);
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`login fields and keyboard focus have visible boundaries in ${colorScheme}`, async ({page}) => {
    await page.emulateMedia({colorScheme});
    await page.route('**/api/**', route => {
      if (new URL(route.request().url()).pathname === '/api/auth/bootstrap-status') {
        return route.fulfill({json: {bootstrap_required: false}});
      }
      return route.fulfill({status: 401, json: {detail: 'Not authenticated'}});
    });
    await page.goto('/');
    const input = page.getByRole('textbox', {name: 'Email'});
    await expect(input).toBeVisible();
    const colors = await input.evaluate(element => ({
      border: getComputedStyle(element).borderTopColor,
      input: getComputedStyle(element).backgroundColor,
      card: getComputedStyle(element.closest('form')!).backgroundColor,
    }));
    expect(contrast(colors.border, colors.input)).toBeGreaterThanOrEqual(3);
    expect(contrast(colors.border, colors.card)).toBeGreaterThanOrEqual(3);
    await page.keyboard.press('Tab');
    await expect(input).toBeFocused();
    await expect(input).toHaveCSS('outline-style', 'solid');
    await expect(input).toHaveCSS('outline-width', '3px');
    const outline = await input.evaluate(element => getComputedStyle(element).outlineColor);
    expect(contrast(outline, colors.card)).toBeGreaterThanOrEqual(3);
  });
}

const project = {id: 'synthetic-layout', title: 'Studio', description: '',
  created_at: '2026-10-11T12:00:00Z', updated_at: '2026-10-11T12:00:00Z', archived_at: null,
  output_drive_folder_id: null, output_drive_folder_url: null, output_drive_folder_name: null};
const history = Array.from({length: 12}, (_, index) => ({
  id: `synthetic-job-${index}`, project_id: project.id, status: 'completed', title: `Запись ${index + 1}`,
  provider: 'elevenlabs', source_count: 1, source_names: ['synthetic.wav'], sources: [],
  created_at: `2026-10-11T12:${String(index).padStart(2, '0')}:00Z`, updated_at: '2026-10-11T12:30:00Z',
  finished_at: '2026-10-11T12:30:00Z', started_at: null, cancelled_at: null, cancel_requested_at: null,
  terminal_dismissed_at: '2026-10-11T12:30:00Z', attempt_count: 1, error_code: null, error_message: null,
  primary_output_url: `https://docs.google.com/document/d/synthetic-${index}/edit`,
}));

async function fixtures(page: Page) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, '');
    let value: unknown = {ok: true};
    if (path === '/auth/session' || path === '/auth/csrf') value = {authenticated: true, csrf_token: 'synthetic-csrf', user: {id: 'synthetic-layout-owner', email: 'layout@example.test', role: 'admin', accent_color: 'blue'}};
    else if (path === '/auth/bootstrap-status') value = {bootstrap_required: false};
    else if (path === '/projects') value = {projects: [project], next_cursor: null};
    else if (path === '/transcriptions/workspace') value = {project, created: false};
    else if (path.endsWith('/sources')) value = {sources: [], next_cursor: null};
    else if (path.endsWith('/jobs')) value = {jobs: history, next_cursor: null};
    else if (/^\/jobs\/synthetic-job-\d+$/.test(path)) value = history.find(job => path.endsWith(job.id));
    else if (path.endsWith('/outputs')) value = {job_id:path.split('/')[2], job_status:'completed', output_count:0, outputs:[]};
    else if (path === '/credentials') value = {credentials: [{id: 'synthetic-key', provider: 'elevenlabs', label: 'Тестовый ключ', status: 'active', masked_value: '••••1234', active_version: 1}]};
    else if (path === '/account/preferences') value = {source_retention_ttl_seconds: 259200, allowed_source_retention_ttl_seconds: [259200, 604800, 2592000], accent_color: 'blue', allowed_accent_colors: ['blue','violet','teal','rose']};
    else if (path === '/google/connection') value = {connected: true, status: 'active', google_email: 'layout@example.test', scopes: 'openid email https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly', connected_at:'2026-10-11T12:00:00Z', revoked_at:null, picker_ready:true, picker_configured:true, picker_scope_ready:true, reconnect_required:false};
    else if (path === '/google/picker/session') value = {access_token: 'synthetic-token', api_key: 'synthetic-key', app_id: 'synthetic-id', scope_ready: true};
    else if (path === '/google/output-folder-favorites') value = {favorites: []};
    else if (path === '/stt/providers') value = {providers: [{provider: 'elevenlabs', display_name: 'ElevenLabs', byok_enabled: true, modes: [{mode: 'standard', model: 'scribe_v2', transport: 'batch', languages: ['ru','en','detect'], diarization: true, dictionaries: true, file_constraints: {max_bytes: 26214400, max_duration_seconds: 14400, audio_channels: [1,2]}, health: {available: true, consecutive_failures: 0, retry_after_seconds: null}}]}]};
    else if (path === '/stt/dictionaries') value = {dictionaries: []};
    else if (path.endsWith('/realtime/drafts/latest')) value = {draft: null};
    else if (path.endsWith('/audio-preparations')) value = {result_cleanup_supported:true, jobs: [{id: 'synthetic-audio', project_id: project.id, title: 'Сохранённая копия', status: 'completed', progress: {stage: 'completed', percent: 100}, source_ids: [], output: {download_ready: false, export_ready: false, source_id: null, google_drive_url: 'https://drive.google.com/file/d/synthetic-audio/view'}}]};
    else if (path === '/sources/upload-policy') value = {local_upload_enabled: true, max_upload_bytes: 536870912, multipart_threshold_bytes: 16777216, multipart_part_size_bytes: 8388608, supported_mime_prefixes: ['audio/','video/'], supported_mime_types: ['application/ogg']};
    else if (path.includes('/google/drive/folders/') && path.endsWith('/children')) value = {folder_id: 'root', items: Array.from({length: 12}, (_, index) => ({id: `synthetic-folder-${index}`, name: `Папка ${index}`, mime_type: 'application/vnd.google-apps.folder', size_bytes: null, web_view_link: null, created_time: null, modified_time: '2026-10-11T12:00:00Z', is_folder: true})), next_page_token: null};
    await route.fulfill({json: value});
  });
  // Fixtures never send external requests, even if an unexpected SDK path opens.
  await page.route(/^https:\/\/(?!127\.0\.0\.1)/, route => {
    const url = new URL(route.request().url());
    const headers = {'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization', 'access-control-allow-methods': 'GET, OPTIONS'};
    if (url.hostname === 'www.googleapis.com' && route.request().method() === 'OPTIONS')
      return route.fulfill({status: 204, headers});
    if (url.hostname === 'www.googleapis.com' && url.pathname.endsWith('/files/root'))
      return route.fulfill({headers, json: {id: 'synthetic-root', name: 'Мой диск', mimeType: 'application/vnd.google-apps.folder', capabilities: {canAddChildren: true}}});
    if (url.hostname === 'www.googleapis.com' && url.pathname.endsWith('/drives'))
      return route.fulfill({headers, json: {drives: []}});
    if (url.hostname === 'www.googleapis.com')
      return route.fulfill({headers, json: {files: Array.from({length: 12}, (_, index) => ({id: `synthetic-folder-${index}`, name: `Папка ${index}`, mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-10-11T12:00:00Z', capabilities: {canAddChildren: true}}))}});
    return route.abort();
  });
}

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`Appearance choices, Telegram and Batch keep enough room ${viewport.width}`, async ({page}, testInfo) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme: viewport.width === 768 ? 'light' : 'dark'});
    await fixtures(page);
    await page.route('**/api/notifications/preferences', route => route.fulfill({json:{
      channels: {
        web_push: {enabled:false, configured:false, subscription_count:0, vapid_public_key:null},
        email: {enabled:false, configured:false},
        telegram: {enabled:true, configured:true},
      },
      recent_deliveries: [],
    }}));
    await page.goto('/settings');
    const sections = page.getByRole('region',{name:'Основное'});
    await expect(sections.getByRole('button')).toHaveCount(3);
    await expect(page.getByRole('region',{name:'Управление'}).getByRole('button')).toHaveCount(3);
    await sections.getByRole('button',{name:'Подключения',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Подключения',level:1})).toBeVisible();
    const jump = page.getByRole('navigation',{name:'На этой странице'});
    await expect(jump.getByRole('link')).toHaveCount(3);
    await jump.getByRole('link',{name:'Компьютер',exact:true}).press('Enter');
    await expect(page.getByRole('heading',{name:'Компьютер',level:2})).toBeFocused();
    await page.getByRole('button',{name:/Уведомления.*Доставка в Telegram/}).click();
    await expect(page.getByRole('tab',{name:'Уведомления',exact:true})).toHaveAttribute('aria-selected','true');
    await page.goto('/settings/appearance');
    const themes = page.getByRole('group', {name:'Тема интерфейса', exact:true});
    const light = themes.getByRole('button', {name:'Светлая', exact:true});
    const dark = themes.getByRole('button', {name:'Тёмная', exact:true});
    await expect(themes.getByRole('button')).toHaveCount(4);
    const lightBox = (await light.boundingBox())!;
    const darkBox = (await dark.boundingBox())!;
    expect(lightBox.x).toBeCloseTo(darkBox.x);
    expect(darkBox.y).toBeGreaterThan(lightBox.y);
    expect(lightBox.width).toBeCloseTo(darkBox.width);
    const oled = themes.getByRole('button', {name:'OLED', exact:true});
    await oled.click();
    await expect(oled).toHaveAttribute('aria-pressed','true');
    const accents = page.getByRole('group', {name:'Акцент OLED', exact:true});
    await expect(accents.getByRole('button')).toHaveCount(4);
    await expect(accents.getByRole('button', {name:'Синий'})).toHaveAttribute('aria-pressed','true');
    await noHorizontalOverflow(page);
    await page.screenshot({path:testInfo.outputPath('appearance.png')});
    await (viewport.width === 768 ? light : dark).click();

    await page.getByRole('tab', {name:'Уведомления', exact:true}).click();
    const telegram = page.locator('.notification-channel');
    const title = telegram.getByRole('heading', {name:'Telegram', exact:true});
    const toggle = telegram.getByRole('switch', {name:'Уведомления в Telegram', exact:true});
    await expect(toggle).toBeVisible();
    const card = (await telegram.boundingBox())!;
    const heading = (await title.boundingBox())!;
    const button = (await toggle.boundingBox())!;
    expect(heading.width).toBeGreaterThanOrEqual(100);
    expect(heading.height).toBeLessThan(40);
    expect(button.x + button.width).toBeLessThan(card.x + card.width);
    await noHorizontalOverflow(page);
    await page.screenshot({path:testInfo.outputPath('telegram.png')});

    await page.getByRole('button', {name:'Расшифровки', exact:true}).click();
    const composer = page.getByRole('form', {name:'Композитор пакетных задач', exact:true});
    const source = composer.getByRole('combobox', {name:'Существующий файл для задачи 1', exact:true});
    await expect(source).toBeVisible();
    await source.scrollIntoViewIfNeeded();
    const editor = (await composer.boundingBox())!;
    const sourceBox = (await source.boundingBox())!;
    const recognition = (await composer.getByRole('group', {name:'Распознавание', exact:true}).boundingBox())!;
    expect(sourceBox.x - editor.x).toBeLessThan(52);
    expect(sourceBox.width).toBeGreaterThanOrEqual(220);
    if (viewport.width === 1280) expect(recognition.x).toBeGreaterThan(sourceBox.x + sourceBox.width);
    else expect(recognition.y).toBeGreaterThan(sourceBox.y);
    await noHorizontalOverflow(page);
    await page.screenshot({path:testInfo.outputPath('batch.png')});
  });

  test(`Credential picker and destructive confirmation fit the workspace ${viewport.width}`, async ({page}, testInfo) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme: viewport.width === 768 ? 'dark' : 'light'});
    await fixtures(page);
    let mutations = 0;
    await page.route('**/api/credentials/**', route => {
      if (route.request().method() !== 'GET') mutations += 1;
      return route.fulfill({json:{ok:true}});
    });
    await page.goto('/settings/connections');
    await page.getByText('Сервисы распознавания и ключи',{exact:true}).click();
    const anchors = page.getByRole('navigation', {name:'На этой странице'});
    const computer = page.getByRole('heading', {name:'Компьютер', exact:true});
    await anchors.getByRole('link', {name:'Компьютер', exact:true}).press('Enter');
    await expect(computer).toBeFocused();
    await expect(computer).toHaveCSS('outline-width', '2px');
    await expect(computer).toBeInViewport();
    await page.getByRole('button', {name:'Добавить ключ', exact:true}).click();
    const provider = page.getByRole('button', {name:'Провайдер', exact:true});
    await provider.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('button', {name:'ElevenLabs', exact:true})).toHaveAttribute('aria-pressed','true');
    await noHorizontalOverflow(page);
    await page.screenshot({path:testInfo.outputPath('provider-picker.png')});
    await page.getByRole('button', {name:'Т-Банк VoiceKit', exact:true}).click();
    await expect(provider).toHaveText('Т-Банк VoiceKit');
    await expect(page.getByLabel('API_KEY VoiceKit', {exact:true})).toBeVisible();
    const actions = page.getByRole('button', {name:'Другие действия с ключом Тестовый ключ'});
    await actions.click();
    await page.getByRole('menuitem', {name:'Удалить навсегда'}).click();
    const dialog = page.getByRole('dialog', {name:'Удалить ключ «Тестовый ключ» навсегда?'});
    await expect(dialog.getByRole('button', {name:'Отмена'})).toBeFocused();
    await noHorizontalOverflow(page);
    await page.screenshot({path:testInfo.outputPath('credential-delete.png')});
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
    expect(mutations).toBe(0);
  });

  test(`Recording actions and queued cancellation share the visible selection and confirmation ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme: viewport.width === 768 ? 'dark' : 'light'});
    await fixtures(page);
    const recorded = {...history[0], title:'Разбор дорожной карты', source_count:0};
    const queued = {...history[1], title:'Запись в очереди', status:'queued', terminal_dismissed_at:null, finished_at:null,
      primary_output_url:undefined, source_count:0};
    const cancelled = {...queued, status:'cancelled', cancelled_at:history[1].updated_at, finished_at:history[1].updated_at};
    let cancelPosts = 0;
    await page.route('**/api/projects/*/jobs*', route =>
      route.fulfill({json:{jobs:[recorded, cancelPosts ? cancelled : queued], next_cursor:null}}));
    await page.route('**/api/jobs/synthetic-job-0', route => route.fulfill({json:recorded}));
    await page.route('**/api/jobs/synthetic-job-1', route => route.fulfill({json:cancelPosts ? cancelled : queued}));
    await page.route('**/api/jobs/synthetic-job-1/cancel', route => {
      expect(route.request().method()).toBe('POST');
      cancelPosts += 1;
      return route.fulfill({json:cancelled});
    });
    await page.goto('/transcriptions');
    await page.getByRole('tab', {name:'История',exact:true}).click();
    const recordingMenu = page.getByRole('button', {name:'Действия с записью: Разбор дорожной карты',exact:true});
    const menuIcon = recordingMenu.locator('[aria-hidden="true"]');
    await expect(menuIcon).toHaveCSS('mask-image', /\/icons\/studio\/more-horizontal\.svg/);
    await expect(menuIcon).toHaveCSS('width', '24px');
    await expect(menuIcon).toHaveCSS('height', '24px');
    const checkbox = page.getByRole('checkbox', {name:'Выбрать «Разбор дорожной карты»',exact:true});
    await recordingMenu.focus();
    await page.keyboard.press('ArrowDown');
    const historyMenu = page.getByRole('menu', {name:'Действия с записью: Разбор дорожной карты',exact:true});
    await expect(historyMenu.getByRole('menuitem', {name:'Открыть запись'})).toBeFocused();
    await expect(historyMenu.getByRole('menuitem', {name:'Закрыть'})).toBeInViewport();
    await historyMenu.getByRole('menuitem', {name:'Закрыть'}).click({trial:true});
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(checkbox).toBeChecked();
    await expect(recordingMenu).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(historyMenu.getByRole('menuitem', {name:'Снять выбор'})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(recordingMenu).toBeFocused();
    await recordingMenu.click();
    await historyMenu.getByRole('menuitem', {name:'Снять выбор'}).click();
    await expect(checkbox).not.toBeChecked();
    await expect(page.getByRole('button', {name:/Очистить выбранное/})).toHaveCount(0);
    await recordingMenu.click();
    await historyMenu.getByRole('menuitem', {name:'Открыть запись'}).click();
    const recordDetails = page.getByRole('dialog', {name:'Разбор дорожной карты',exact:true});
    await expect(recordDetails).toBeVisible();
    await recordDetails.getByRole('button', {name:'Закрыть детали'}).click();
    await expect(recordingMenu).toBeFocused();
    await noHorizontalOverflow(page);

    await page.getByRole('tab', {name:'Из записи',exact:true}).click();
    const currentTasks = page.getByRole('region', {name:'Текущие задачи'});
    const showTasks = currentTasks.getByRole('button', {name:'Показать задачи'});
    const jobMenu = page.getByRole('button', {name:'Действия задания: Запись в очереди',exact:true});
    await expect(showTasks).toHaveAttribute('aria-expanded', 'false');
    await expect(jobMenu).toBeHidden();
    await showTasks.click();
    await expect(jobMenu).toBeVisible();
    await page.getByRole('tab', {name:'История',exact:true}).click();
    await page.getByRole('tab', {name:'Из записи',exact:true}).click();
    await expect(jobMenu).toBeVisible();
    if (viewport.width === 390) {
      await page.reload();
      await expect(jobMenu).toBeVisible();
      await currentTasks.getByRole('button', {name:'Свернуть задачи'}).click();
      await page.reload();
      await expect(jobMenu).toBeHidden();
      await showTasks.click();
    }
    await jobMenu.click();
    await page.getByRole('menuitem', {name:'Отменить задание…',exact:true}).click();
    const heading = page.getByRole('heading', {name:'Отменить расшифровку?',exact:true});
    await expect(heading).toBeFocused();
    const continueButton = page.getByRole('button', {name:'Продолжить обработку',exact:true});
    const confirmButton = page.getByRole('button', {name:'Отменить задание',exact:true});
    await expect(continueButton).toBeInViewport();
    await expect(confirmButton).toBeInViewport();
    expect(cancelPosts).toBe(0);
    await continueButton.click();
    await expect(jobMenu).toBeFocused();
    expect(cancelPosts).toBe(0);
    await jobMenu.click();
    await page.getByRole('menuitem', {name:'Отменить задание…',exact:true}).click();
    await confirmButton.click();
    await expect(heading).toHaveCount(0);
    await expect(page.getByText('Задача отменена.', {exact:true}).first()).toBeVisible();
    expect(cancelPosts).toBe(1);
  });
}

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`Long recording consent stays visible and sends one confirmed token ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme:viewport.width === 768 ? 'dark' : 'light'});
    await fixtures(page);
    const job = {...history[0], status:'failed', title:'Длинная синтетическая запись',
      terminal_dismissed_at:null, primary_output_url:undefined, error_code:'media_duration_confirmation_required',
      sources:[{id:'synthetic-long-source', project_id:project.id, source_type:'local_upload',
        original_filename:'synthetic.wav', mime_type:'audio/wav', size_bytes:1000, upload_status:'uploaded',
        uploaded_at:history[0].created_at, expires_at:null, deleted_at:null, delete_reason:null,
        created_at:history[0].created_at, updated_at:history[0].updated_at, position:0, job_source_status:'queued'}]};
    const token = 'c'.repeat(64);
    const retry = {job_id:job.id, job_status:'failed', available:true, reason:'available',
      attempt_count:1, max_attempts:3, missing_output_count:1, retry_safe_source_count:1,
      resumable_provider_part_count:0, provider_total_part_count:0, provider_failure_code:null,
      long_duration_preflight:{source_duration_seconds:16800, selected_duration_seconds:15120,
        nominal_cost:'1.26', currency:'USD', rate_per_hour:'0.30', effective_date:'2026-10-06',
        source:'elevenlabs_public_api_pricing', provider:'elevenlabs', additional_source_count:0,
        maximum_seconds_per_source:21600, basis:'measured_duration_x_immutable_public_tariff',
        invoice_debit:false, confirmation_token:token}};
    const accepted = {...retry, job_status:'queued', missing_output_count:0, retry_safe_source_count:0, long_duration_preflight:null};
    const posts: unknown[] = [];
    await page.route('**/api/projects/*/jobs*', route => route.fulfill({json:{
      jobs:posts.length ? [{...job, status:'queued', error_code:null}] : [job], next_cursor:null,
    }}));
    await page.route('**/api/jobs/synthetic-job-0', route =>
      route.fulfill({json:posts.length ? {...job, status:'queued', error_code:null} : job}));
    await page.route('**/api/jobs/synthetic-job-0/retry', route => {
      if (route.request().method() === 'POST') {
        posts.push(route.request().postDataJSON());
        return route.fulfill({json:accepted});
      }
      return route.fulfill({json:posts.length ? accepted : retry});
    });
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.type()); return dialog.dismiss(); });
    await page.goto('/transcriptions');
    const currentTasks = page.getByRole('region', {name:'Текущие задачи'});
    await currentTasks.getByRole('button', {name:'Показать задачи'}).click();
    await currentTasks.getByRole('button', {name:'Открыть',exact:true}).click();
    const trigger = page.getByRole('button', {name:'Повторить безопасную обработку',exact:true});
    await expect(trigger).toBeVisible();
    await trigger.focus();
    await page.keyboard.press('Enter');
    const consent = page.getByRole('region', {name:'Подтверждение запуска',exact:true});
    const heading = page.getByRole('heading', {name:'Подтвердите обработку длинной записи',exact:true});
    await expect(heading).toBeFocused();
    await expect(consent.getByText('4 ч 12 мин')).toBeVisible();
    await expect(consent.getByText('1,26 USD')).toBeVisible();
    await expect(consent.getByText('Облачное распознавание · ElevenLabs')).toBeVisible();
    const back = consent.getByRole('button', {name:'Назад',exact:true});
    const launch = consent.getByRole('button', {name:'Подтвердить и запустить',exact:true});
    for (const action of [back, launch]) await expect(action).toBeInViewport();
    await noHorizontalOverflow(page);
    expect(posts).toEqual([]);
    await back.focus();
    await page.keyboard.press('Enter');
    await expect(trigger).toBeFocused();
    expect(posts).toEqual([]);
    await page.keyboard.press('Enter');
    await expect(heading).toBeFocused();
    await launch.press('Enter');
    await expect(consent).toHaveCount(0);
    await expect(page.getByText('Безопасный повтор поставлен в очередь.').first()).toBeVisible();
    expect(posts).toEqual([{confirm_remaining_provider_cost:false, confirm_long_duration_cost:true, long_duration_confirmation_token:token}]);
    expect(dialogs).toEqual([]);
  });
}

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`original audio trim survives reload without page overflow ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme: viewport.width === 768 ? 'dark' : 'light'});
    await fixtures(page);
    const audio = {id:'synthetic-trim', project_id:project.id, title:'Synthetic interval', status:'preview_ready',
      progress:{stage:'preview_ready',percent:100}, source_ids:[], input_count:1, inputs:[],
      options:{output_format:'wav',trim_start_seconds:0,trim_end_seconds:null},
      preview:{input_duration_seconds:7200,estimated_output_duration_seconds:7200,copy_compatible:true,
        visual:{removed_seconds:0,sources:[{position:0,duration_seconds:7200,peaks:[0.1,0.8,0.5,0.2],silences:[],silence_count:0,intervals_truncated:false,
          speech_status:'available',speech_intervals:[{start:100,end:200}],speech_truncated:false}]}},output:null};
    await page.route(/\/api\/projects\/[^/]+\/audio-preparations(?:\?view=workspace)?$/,route=>route.fulfill({json:{jobs:[audio]}}));
    const requests: unknown[] = [];
    await page.route('**/api/audio-preparations/synthetic-trim/trim',async route=>{
      const value=route.request().postDataJSON(); requests.push(value);
      audio.options={output_format:value.output_format,trim_start_seconds:value.start_seconds,trim_end_seconds:value.end_seconds};
      await route.fulfill({json:audio});
    });
    await page.goto('/audio');
    const editor=page.getByRole('group',{name:'Обрезка аудио'});
    await expect(editor).toBeVisible();
    const format = editor.getByRole('button', {name:'Формат результата',exact:true});
    const fieldIcon = format.locator('[aria-hidden="true"]');
    await expect(fieldIcon).toHaveCSS('mask-image', /\/icons\/studio\/chevron-down\.svg/);
    await expect(fieldIcon).toHaveCSS('width', '24px');
    await expect(fieldIcon).toHaveCSS('height', '24px');
    await format.focus();
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog', {name:'Формат фрагмента'});
    await expect(picker.getByRole('button', {name:'WAV',pressed:true})).toBeFocused();
    const pickerBounds = (await picker.boundingBox())!;
    expect(pickerBounds.x).toBeGreaterThanOrEqual(0);
    expect(pickerBounds.x + pickerBounds.width).toBeLessThanOrEqual(viewport.width);
    expect(pickerBounds.y + pickerBounds.height).toBeLessThanOrEqual(viewport.height);
    await picker.getByRole('button', {name:'FLAC'}).click();
    await page.keyboard.press('Escape');
    await expect(format).toBeFocused();
    await expect(format).toContainText('WAV');
    await page.keyboard.press('Enter');
    await picker.getByRole('button', {name:'FLAC'}).click();
    await picker.getByRole('button', {name:'Готово'}).click();
    await expect(format).toContainText('FLAC');
    await expect(format).toBeFocused();
    await editor.getByLabel('Начало',{exact:true}).fill('600');
    await editor.getByLabel('Конец',{exact:true}).fill('5400');
    await editor.getByLabel('Масштаб шкалы').selectOption('4');
    await editor.getByRole('slider',{name:'Конец выделения',exact:true}).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(editor.getByLabel('Конец',{exact:true})).toHaveValue('01:29:59.99');
    await noHorizontalOverflow(page);
    await editor.getByRole('button',{name:'Применить границы',exact:true}).click();
    expect(requests).toEqual([{start_seconds:600,end_seconds:5399.99,output_format:'flac'}]);
    await page.reload();
    await expect(editor.getByLabel('Начало',{exact:true})).toHaveValue('00:10:00');
    await expect(editor.getByLabel('Конец',{exact:true})).toHaveValue('01:29:59.99');
    await expect(format).toContainText('FLAC');
    await noHorizontalOverflow(page);
  });
}

test('analytics belongs to history and legacy settings links open the history view', async ({page}) => {
  await page.setViewportSize({width: 390, height: 600});
  await fixtures(page);
  await page.route('**/api/projects/*/transcription-analytics?*', route => route.fulfill({status: 503, json:{}}));
  await page.goto('/settings/analytics');
  await expect(page).toHaveURL(/\/transcriptions\?mode=history$/);
  const summary = page.getByRole('region', {name:'Аналитика расшифровок'});
  await expect(summary.getByText('За 30 дней')).toBeHidden();
  const search = page.getByRole('searchbox', {name:/Поиск по названию/});
  await expect(search).toBeInViewport({ratio: 1});
  await search.fill('Запись 3');
  await summary.getByRole('button', {name:'Показать', exact:true}).click();
  await expect(summary.getByText('За 30 дней')).toBeVisible();
  await expect(summary.getByText('Не удалось загрузить сводку.')).toBeVisible();
  await expect(search).toBeVisible();
  await summary.getByRole('button', {name:'Открыть подробную аналитику', exact:true}).click();
  await expect(search).toBeHidden();
  await expect(page.getByRole('heading', {name:'Аналитика расшифровок', exact:true})).toBeFocused();
  await page.getByRole('button', {name:'К истории', exact:true}).click();
  await expect(search).toHaveValue('Запись 3');
  await expect(summary.getByRole('button', {name:'Открыть подробную аналитику', exact:true})).toBeFocused();
  await page.getByRole('tab', {name:'Из записи', exact:true}).click();
  await expect(page.getByRole('heading', {name:'Аналитика расшифровок', exact:true})).toHaveCount(0);
  await page.goto('/settings');
  await expect(page.getByRole('button', {name:'Аналитика и расход', exact:true})).toHaveCount(0);
  await noHorizontalOverflow(page);
});

test('Batch selection preserves disabled providers and multiple dictionaries', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await fixtures(page);
  await page.route('**/api/stt/dictionaries',route=>route.fulfill({json:{dictionaries:[
    {id:'synthetic-work',name:'Рабочие термины',active:true,entries:[{kind:'term',value:'pipeline'}],updated_at:'2026-11-29T10:00:00Z'},
    {id:'synthetic-lecture',name:'Лекции',active:true,entries:[{kind:'term',value:'рефлексия'}],updated_at:'2026-11-29T10:00:00Z'},
  ]}}));
  await page.goto('/transcriptions');
  const provider = page.getByRole('button', {name:'Провайдер транскрибации',exact:true});
  await provider.click();
  const providerPicker = page.getByRole('dialog', {name:'Провайдер',exact:true});
  await expect(providerPicker.getByRole('button', {name:'ElevenLabs',pressed:true})).toBeFocused();
  await expect(providerPicker.getByRole('button', {name:/Т-Банк VoiceKit/})).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(provider).toBeFocused();
  const dictionaries = page.getByRole('button', {name:'Словари',exact:true});
  await dictionaries.click();
  const picker = page.getByRole('dialog', {name:'Словарь',exact:true});
  await picker.getByRole('button', {name:'Рабочие термины'}).click();
  await picker.getByRole('button', {name:'Лекции',exact:true}).click();
  await expect(picker.getByRole('button', {pressed:true})).toHaveCount(2);
  await picker.getByRole('button', {name:'Готово'}).click();
  await expect(dictionaries).toContainText('Рабочие термины, Лекции');
  await dictionaries.click();
  await picker.getByRole('button', {name:'Без словаря'}).click();
  await picker.getByRole('button', {name:'Готово'}).click();
  await expect(dictionaries).toContainText('Без словаря');
  await noHorizontalOverflow(page);
});

for (const viewport of [
  {width:1280,height:720}, {width:768,height:1024}, {width:390,height:844}, {width:390,height:600},
]) {
  test(`inline audio sources stay usable at ${viewport.width}×${viewport.height}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    await page.goto('/audio');
    const group = page.getByRole('group', {name:'Добавить файлы', exact:true});
    const sourceButtons = group.getByRole('button');
    await expect(sourceButtons).toHaveText(['С устройства','Google Drive','Яндекс Диск','Из файлов Studio']);
    const device = group.getByRole('button', {name:'С устройства', exact:true});
    const saved = group.getByRole('button', {name:'Из файлов Studio', exact:true});
    const settings = page.getByRole('heading', {name:'Подготовка', exact:true});
    const uploads: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/local-upload/')) uploads.push(request.url());
    });
    await expect(device).toBeInViewport();
    await expect(saved).toBeInViewport();
    await expect(settings).toBeVisible();
    const cancelled = page.waitForEvent('filechooser');
    await device.click();
    await (await cancelled).setFiles([]);
    await expect(page.getByText('Где обработать файлы?', {exact:true})).toBeHidden();
    const chosen = page.waitForEvent('filechooser');
    await device.click();
    await (await chosen).setFiles({name:'draft.wav', mimeType:'audio/wav', buffer:Buffer.from('synthetic')});
    await expect(page.getByText('Где обработать файлы?', {exact:true})).toBeFocused();
    await page.getByRole('button', {name:/Обработать в Studio/}).click();
    const autoDelete = page.getByRole('checkbox', {name:/Удалять после подтверждённого/});
    await expect(autoDelete).toBeFocused();
    await expect(autoDelete).toBeChecked();
    await autoDelete.uncheck();
    const retention = page.getByRole('combobox', {name:'Хранить исходники аудио'});
    await expect(retention.locator('option')).toHaveText(['3 дня','7 дней','30 дней']);
    await retention.selectOption('30');
    await page.keyboard.press('Escape');
    await expect(page.getByText('Где обработать файлы?', {exact:true})).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(device).toBeFocused();
    await expect(device).toHaveAttribute('aria-expanded','false');
    expect(uploads).toEqual([]);
    await saved.click();
    const picker = page.getByRole('dialog', {name:'Файлы в Studio'});
    await expect(picker.getByRole('heading', {name:'Файлы в Studio'})).toBeFocused();
    await expect(picker.getByText('Сохранённых файлов пока нет.')).toBeVisible();
    await expect(picker.getByRole('button', {name:'Применить выбор'})).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
    await expect(saved).toBeFocused();
    await noHorizontalOverflow(page);
  });
}

test('inline audio cloud choices open their pickers and cancel without adding files', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await fixtures(page);
  const root = {path:'disk:/', name:'Мой диск', is_folder:true, fingerprint:'f'.repeat(64),
    mime_type:null, size_bytes:null, modified:null};
  await page.route('**/api/yandex/resources/list', route =>
    route.fulfill({json:{folder:root, items:[], next_offset:null}}));
  const mutations: string[] = [];
  await page.route('**/api/projects/*/sources/*', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    mutations.push(route.request().url());
    return route.abort();
  });
  await page.goto('/audio');
  const sources = page.getByRole('group', {name:'Добавить файлы', exact:true});
  for (const [name, title] of [
    ['Google Drive', 'Выберите аудио или видео'],
    ['Яндекс Диск', 'Выберите записи на Яндекс Диске'],
  ]) {
    const trigger = sources.getByRole('button', {name, exact:true});
    await trigger.click();
    const dialog = page.getByRole('dialog', {name:title, exact:true});
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  }
  expect(mutations).toEqual([]);
  await expect(page.getByRole('heading', {name:'Подготовка', exact:true})).toBeVisible();
});

test('local WAV result survives route navigation and a truncated WAV requests a healthy copy', async ({page}) => {
  await fixtures(page);
  await page.goto('/audio');
  await page.getByRole('button', { name: 'С устройства', exact: true }).click();
  const input = page.getByLabel('Выбрать файлы с устройства');
  const useDevice = page.getByRole('button', {name:/Обработать на устройстве.*Файлы остаются в браузере/});
  const process = page.getByRole('button', {name: 'Обработать на устройстве', exact: true});
  const wav = Buffer.alloc(44 + 16000 * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);

  await input.setInputFiles({name: 'truncated.wav', mimeType: 'audio/wav', buffer: wav.subarray(0, 50)});
  await useDevice.click();
  await process.click();
  await expect(page.getByText(/Структура WAV повреждена/)).toBeVisible();
  await page.getByRole('button', { name: 'С устройства', exact: true }).click();
  await input.setInputFiles({name: 'recording.wav', mimeType: 'audio/wav', buffer: wav});
  await useDevice.click();
  await process.click();
  const download = page.getByRole('link', {name: 'Скачать файл'});
  await expect(download).toHaveAttribute('href', /^blob:/);
  const previousUrl = await download.getAttribute('href');
  await page.getByRole('button', { name: 'С устройства', exact: true }).click();
  await input.setInputFiles({name: 'cancelled.wav', mimeType: 'audio/wav', buffer: wav});
  await page.getByRole('button', {name:'Отмена', exact:true}).click();
  await expect(download).toHaveAttribute('href', previousUrl!);
  const navigation = page.getByRole('navigation');
  await navigation.getByRole('button', {name: 'Обзор', exact: true}).click();
  await navigation.getByRole('button', {name: 'Подготовка аудио', exact: true}).click();
  await expect(download).toHaveAttribute('href', previousUrl!);
});

async function noHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    viewport: window.innerWidth,
    width: document.documentElement.scrollWidth,
    outside: Array.from(document.querySelectorAll('main *')).filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.width && rect.right > window.innerWidth + 1 && !node.closest('.settings-section-tabs');
    }).slice(0, 8).map(node => `${node.tagName}.${node.className}`),
  }));
  expect(overflow.width, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.viewport + 1);
}

test('production media policy permits same-origin and local blob playback', async ({page}) => {
  const policy=readFileSync(resolve(process.cwd(),'../../deploy/studio/studio-security-headers.conf'),'utf8').match(/Content-Security-Policy "([^"]+)"/)![1];
  const wav=Buffer.alloc(44+32000);
  wav.write('RIFF',0);wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);
  wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(32000,40);
  await page.route('**/synthetic-media.wav',route=>route.fulfill({contentType:'audio/wav',body:wav}));
  await page.route('**/synthetic-media',route=>route.fulfill({headers:{'content-type':'text/html','content-security-policy':policy},body:'<audio id="server" controls preload="metadata" src="/synthetic-media.wav"></audio><audio id="local" controls preload="metadata"></audio>'}));
  await page.goto('/synthetic-media');
  await page.locator('#local').evaluate((element,bytes)=>{
    (element as HTMLAudioElement).src=URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:'audio/wav'}));
  },Array.from(wav));
  for(const id of ['server','local']) {
    await expect.poll(()=>page.locator(`#${id}`).evaluate(element=>(element as HTMLAudioElement).duration)).toBe(1);
    expect(await page.locator(`#${id}`).evaluate(async element=>{const player=element as HTMLAudioElement;player.muted=true;await player.play();const playing=!player.paused;player.pause();return playing;})).toBe(true);
  }
});

for (const viewport of [{width: 1280, height: 720}, {width: 768, height: 1024}, {width: 390, height: 844}]) {
  test(`Batch review preserves the draft and submits only the checked plan ${viewport.width}`, async ({page}) => {
    const sourceId = 'synthetic-prepared-source';
    await page.addInitScript((sourceId) => sessionStorage.setItem('studio-form-draft:v1:batch:synthetic-layout', JSON.stringify({
      rows: [{
        id: 'synthetic-row', source_id: sourceId, output_folder: {folder_id: 'synthetic-root', name: 'Мой диск'},
        segmentation_enabled: true, segments: [{
          id: 'synthetic-segment', title: 'Интервью', start_boundary: '18:20', end_boundary: '46:20',
          ends_at_source_end: false, output_folder: null,
        }],
      }],
    })), sourceId);
    await page.setViewportSize(viewport);
    await fixtures(page);
    await page.route('**/api/projects/*/sources', route => route.fulfill({json: {sources: [{
      id: sourceId, project_id: project.id, source_type: 'local_upload', original_filename: 'synthetic.wav',
      mime_type: 'audio/wav', size_bytes: 24000000, drive_file_url: null, upload_status: 'uploaded',
      uploaded_at: project.created_at, expires_at: null, deleted_at: null, delete_reason: null,
      created_at: project.created_at, updated_at: project.updated_at, prepared_audio: {
        job_id: '00000000-0000-4000-8000-000000000101', input_duration_ms: 3600000, output_duration_ms: 1680000,
        pauses_removed: true, original_timeline_available: true,
      },
    }], next_cursor: null}}));
    const checked: unknown[] = [];
    const created: unknown[] = [];
    let returnMismatchedClip = false;
    await page.route('**/api/projects/*/jobs/batch/preflight', async route => {
      const body = route.request().postDataJSON();
      checked.push(body);
      await route.fulfill({json: {
        provider: body.provider ?? 'elevenlabs', model: 'scribe_v2', operating_mode: body.operating_mode ?? 'standard',
        dictionary_term_count: 0, language_mode: body.language, diarization_enabled: body.options.diarize,
        existing_result_authority: {status: 'partial', reason_code: 'unlinked_catalog_entries_excluded'},
        items: body.items.map((item: {title: string; media_clip_start_seconds: number; media_clip_end_seconds: number}, position: number) => ({
          position, title: item.title, media_clip: {
            start_seconds: item.media_clip_start_seconds, end_seconds: item.media_clip_end_seconds + Number(returnMismatchedClip),
          },
          source: {name: 'synthetic.wav', source_type: 'local_upload', mime_type: 'audio/wav', size_bytes: 24000000, duration_seconds: 1680},
          output_destination: {name: 'Мой диск'},
          existing_result_match: {status: 'no_match', accepted_output_count: 0, resolution: 'not_required'},
          provider_attempt_authority: {status: 'available', reason_code: null, attention_job_id: null},
          planned_outcome: 'process',
        })),
        summary: {process_count: 1, skip_count: 0, blocked_count: 0}, confirmation_required: true,
      }});
    });
    await page.route('**/api/projects/*/jobs/batch', async route => {
      created.push(route.request().postDataJSON());
      await route.fulfill({json: {jobs: [], created_count: 1, replayed: false}});
    });
    await page.goto('/transcriptions');
    const check = page.getByRole('button', {name: 'Проверить задачи (1)'});
    const review = page.getByRole('heading', {name: 'Проверка плана', exact: true});
    const confirm = page.getByRole('button', {name: 'Подтвердить и создать (1)'});
    const clipEnd = page.getByLabel('Конец фрагмента 1 задачи 1');
    await expect(check).toBeEnabled();
    await check.click();
    await expect(review).toBeVisible();
    await expect(review).toBeFocused();
    await expect(clipEnd).toBeHidden();
    await expect(page.getByText('Часть файла: 18:20 — 46:20')).toBeVisible();
    await expect(page.getByText('Папка: Google Drive · Мой диск')).toBeVisible();
    await expect(page.locator('.batch-review-timeline-ticks')).toContainText('1:00:00');
    await expect(confirm).toBeEnabled();
    await noHorizontalOverflow(page);
    expect(created).toEqual([]);
    await page.getByRole('button', {name: 'Изменить план'}).click();
    await expect(page.getByRole('heading', {name: 'Подготовка задач'})).toBeFocused();
    await expect(clipEnd).toHaveValue('46:20');
    await clipEnd.fill('47:00');
    returnMismatchedClip = true;
    await check.click();
    await expect(page.getByText('Не удалось проверить план.', {exact: false})).toBeVisible();
    await expect(confirm).toHaveCount(0);
    expect(created).toEqual([]);
    returnMismatchedClip = false;
    await check.click();
    await expect(page.getByText('Часть файла: 18:20 — 47:00')).toBeVisible();
    await confirm.click();
    await expect.poll(() => created).toEqual([checked[2]]);
    expect(checked).toHaveLength(3);
    expect(created[0]).toMatchObject({items: [{
      source_id: sourceId, output_folder_id: 'synthetic-root', media_clip_start_seconds: 1100, media_clip_end_seconds: 2820,
    }]});
  });

  test(`fragment boundaries and folder disclosure ${viewport.width}`, async ({page}) => {
    await page.addInitScript(() => sessionStorage.setItem('studio-form-draft:v1:batch:synthetic-layout', JSON.stringify({rows:[{
      id:'synthetic-row', source_id:'', output_folder:{folder_id:'synthetic-root',name:'Мой диск'}, segmentation_enabled:false,
      segments:[{id:'synthetic-segment',title:'',start_boundary:'0:00',end_boundary:'',ends_at_source_end:true,output_folder:null}],
    }]})));
    await page.setViewportSize(viewport); await fixtures(page); await page.goto('/transcriptions');
    await page.getByRole('checkbox', {name:/Разделить файл на фрагменты/}).check();
    await page.getByLabel('Количество фрагментов задачи 1').fill('3');
    await page.getByRole('checkbox', {name:'До конца файла', exact:true}).first().uncheck();
    await page.getByLabel('Конец фрагмента 1 задачи 1').fill('0:10');
    await page.getByLabel('Начало фрагмента 2 задачи 1').fill('0:05');
    await page.getByLabel('Конец фрагмента 2 задачи 1').fill('0:12');
    await page.getByLabel('Начало фрагмента 3 задачи 1').fill('0:01');
    const cards = page.locator('.segment-editor');
    await expect(cards).toHaveCount(3);
    for (const card of await cards.all()) {
      await expect(card.locator('.segment-folder-control')).not.toHaveAttribute('open', '');
      await expect(card.locator('.segment-folder-control > summary')).toContainText('Мой диск');
      await expect(card.getByRole('textbox', {name:/Название фрагмента/})).toBeVisible();
      const fields = await card.locator('.segment-boundaries input:not([type="checkbox"])').evaluateAll(nodes =>
        nodes.map(node => ({width: node.getBoundingClientRect().width, right: node.getBoundingClientRect().right})));
      for (const field of fields) { expect(field.width).toBeGreaterThan(60); expect(field.right).toBeLessThanOrEqual(viewport.width); }
    }
    const sizes = await cards.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().height)));
    test.info().annotations.push({type:'fragment-heights', description:JSON.stringify(sizes)});
    await cards.first().locator('.segment-folder-control > summary').click();
    await expect(page.getByRole('button', {name:'Выбрать папку фрагмента 1 задачи 1', exact:true})).toBeVisible();
    await noHorizontalOverflow(page);
    await page.screenshot({path:`../../.tmp/review-fixes-20261018/fragments-${viewport.width}.png`, fullPage:true});
  });

  test(`overview shows measured progress and navigable rows ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme: viewport.width === 768 ? 'dark' : 'light'});
    await fixtures(page);
    const task = {...history[0], title:'Интервью — исследование', status:'processing', terminal_dismissed_at:null,
      finished_at:null, primary_output_url:undefined, source_count:0, source_names:[]};
    const doc = {...history[1], title:'Лекция — введение', source_count:0, source_names:[]};
    const missing = {...history[2], title:'Созвон без ссылки', primary_output_url:undefined, source_count:0, source_names:[]};
    await page.route('**/api/projects/*/jobs*', route => route.fulfill({json:{jobs:[task, doc, missing], next_cursor:null}}));
    await page.route('**/api/jobs/synthetic-job-0', route => route.fulfill({json:task}));
    await page.route(/\/api\/projects\/[^/]+\/audio-preparations(?:\?view=workspace)?$/, route => route.fulfill({json:{jobs:[{
      id:'synthetic-overview', project_id:project.id, status:'processing', title:'Подготовка записи', source_ids:[],
      progress:{percent:60, stage:'audio_processing', work:{
        stage:'audio_processing', completed:3, total:5, unit:'parts', started_at:history[0].created_at,
        updated_at:history[0].updated_at, sequence:3, generation:1,
      }}, output:null,
    }]}}));
    await page.route('**/api/local-execution/devices', route => route.fulfill({json:{devices:[{
      id:'00000000-0000-4000-8000-000000000004', label:'Рабочий ПК', credential_revision:1, online:true,
      ready:true, runtime_status:'ready', runtime_version:'0.1.9', model:'NVIDIA-Nemotron-3.5-Transcribe-30B-A4B',
      model_revision:'a'.repeat(40), last_seen_at:new Date().toISOString(), revoked_at:null,
    }]}}));
    await page.goto('/');
    const inProgress = page.getByRole('article', {name:'В работе'});
    const workItem = inProgress.getByRole('button', {name:/Интервью — исследование/});
    await expect(workItem).toBeVisible();
    await expect(inProgress.getByRole('progressbar', {name:'Подготовка: Подготовка записи'})).toHaveAttribute('value','60');
    await expect(inProgress.getByText(/Обработано 3 части из 5/)).toBeVisible();
    const recent = page.getByRole('article', {name:'Недавние документы'});
    const link = recent.getByRole('link', {name:'Открыть документ: Лекция — введение'});
    await expect(link).toHaveAttribute('href',doc.primary_output_url);
    await expect(link).toHaveAttribute('rel','noopener noreferrer');
    expect(await link.evaluate(node => getComputedStyle(node,'::after').maskImage)).toContain('/icons/studio/chevron-right.svg');
    expect(await link.evaluate(node => getComputedStyle(node,'::after').rotate)).toBe('-90deg');
    const fallback = recent.getByRole('button', {name:'Открыть задачу: Созвон без ссылки'});
    await expect(fallback).toContainText('Ссылка не подтверждена');
    await expect(recent.getByRole('link')).toHaveCount(1);
    const google = page.getByRole('group', {name:'Google Drive',exact:true}).getByRole('button', {name:/^Google Drive/});
    const device = page.getByRole('group', {name:'Windows Companion',exact:true}).getByRole('button', {name:/^Windows Companion/});
    await expect(google).toContainText('Подключён');
    await expect(device).toContainText('Доступен · Рабочий ПК');
    await noHorizontalOverflow(page);
    await workItem.click();
    await expect(page).toHaveURL(/#job-synthetic-job-0$/);
    await expect(page.getByRole('button', {name:'Действия задания: ' + task.title,exact:true})).toBeVisible();
    await page.goBack();
    await google.click();
    await expect(page).toHaveURL(/\/settings\/connections#connection-google-drive$/);
    await expect(page.locator('#connection-google-drive')).toBeFocused();
    await page.goBack();
    await device.click();
    await expect(page).toHaveURL(/\/settings\/devices$/);
  });

  test(`layout overview history audio and menus ${viewport.width}`, async ({page}) => {
    await page.clock.setFixedTime(new Date('2026-10-20T12:00:00Z'));
    await page.setViewportSize(viewport); await fixtures(page); await page.goto('/');
    const navigation = page.getByRole('navigation', {name: 'Основная навигация'});
    await expect(navigation).toBeVisible();
    for (const [label, asset] of [
      ['Обзор', 'grid.svg'], ['Подготовка аудио', 'activity.svg'],
      ['Расшифровки', 'file-text.svg'], ['Настройки', 'settings.svg'],
    ]) {
      const icon = navigation.getByRole('button', {name: label, exact:true}).locator('[aria-hidden="true"]');
      if (viewport.width <= 900) {
        await expect(icon).toBeHidden();
      } else {
        await expect(icon).toBeVisible();
        await expect(icon).toHaveCSS('mask-image', new RegExp('/icons/studio/' + asset));
        await expect(icon).toHaveCSS('width', '18px');
        await expect(icon).toHaveCSS('height', '18px');
      }
    }
    if (viewport.width > 900) {
      const iconOffsets = await navigation.locator('.app-nav-icon').evaluateAll(icons =>
        icons.map(icon => Math.round(icon.getBoundingClientRect().left)));
      expect(new Set(iconOffsets).size).toBe(1);
      expect((await navigation.locator('.app-nav-wide-label').boundingBox())!.height).toBeLessThan(22);
    }
    if (viewport.width <= 900) {
      const buttons = await navigation.getByRole('button').evaluateAll(nodes =>
        nodes.map(node => {
          const {top, width, height} = node.getBoundingClientRect();
          return {top: Math.round(top), width, height};
        }));
      expect(new Set(buttons.map(button => button.top)).size).toBe(1);
      expect((await navigation.boundingBox())!.height).toBeLessThan(110);
      if (viewport.width <= 420) {
        for (const button of buttons) {
          expect(button.width).toBeGreaterThanOrEqual(44);
          expect(button.height).toBeGreaterThanOrEqual(44);
        }
      }
    }
    await expect(page.getByRole('article', {name: 'В работе'}).getByText('Сейчас нет активных задач.')).toBeVisible();
    await expect(page.getByRole('article', {name: 'Недавние документы'}).getByRole('link')).toHaveCount(3);
    await expect(page.locator('.dashboard-workspace-grid')).toBeVisible();
    await noHorizontalOverflow(page);
    if (viewport.width === 390) {
      const boxes = await page.locator('.dashboard-workspace-grid > article').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
      expect(new Set(boxes.map(Math.round)).size).toBe(1);
    }
    await expect(page.getByRole('link',{name:'Открыть документ: Запись 1',exact:true})).toHaveAttribute('href',history[0].primary_output_url);
    await page.getByRole('button',{name:'Открыть задачу: Запись 1',exact:true}).click();
    await expect(page.getByRole('dialog',{name:'Запись 1',exact:true})).toBeVisible();
    await page.keyboard.press('Escape');
    if(await page.locator('.recent-jobs').getAttribute('open') !== null) await page.locator('.recent-jobs > summary').click();
    await navigation.getByRole('button', {name: 'Расшифровки', exact: true}).click();
    const firstSource = page.getByRole('region', {name: 'Источник задачи 1'});
    await expect(firstSource).toBeVisible();
    const sourceBounds = await firstSource.boundingBox();
    expect(sourceBounds).not.toBeNull();
    expect(sourceBounds!.y + await page.evaluate(() => window.scrollY)).toBeLessThan(1100);
    await page.locator('.recent-jobs > summary').click();
    const search = page.getByLabel('Поиск по названию среди загруженных задач');
    await expect(search).toBeVisible();
    await expect(search).toBeEmpty();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.locator('.recent-jobs article[data-job-id]')).toHaveCount(10);
    await page.getByRole('button', {name: 'Следующая страница истории', exact: true}).click();
    await expect(page.locator('.recent-jobs article[data-job-id]')).toHaveCount(2);
    await expect(page.locator('#history-results')).toBeFocused();
    // Scroll positions are integer CSS pixels; layout bounds can be fractional.
    expect(Math.ceil((await page.locator('#history-results').boundingBox())!.y)).toBeGreaterThanOrEqual(0);
    await search.fill('Запись 12');
    await expect(page.locator('article[data-job-id]')).toHaveCount(1);
    await expect(page.getByRole('link', {name: 'Открыть документ'})).toBeVisible();
    await expect(page.getByRole('button', {name:'Сбросить фильтры',exact:true})).toBeVisible();
    const details=page.getByRole('button',{name:'Показать результаты и детали',exact:true});
    await details.click();
    const resultDrawer=page.getByRole('dialog',{name:'Запись 12',exact:true});
    await expect(resultDrawer).toBeVisible();
    await expect(resultDrawer.getByRole('link',{name:'Открыть документ',exact:true})).toHaveAttribute('href',history[11].primary_output_url);
    const resultBounds=await resultDrawer.boundingBox();
    expect(resultBounds!.x).toBeGreaterThanOrEqual(0);
    expect(resultBounds!.x+resultBounds!.width).toBeLessThanOrEqual(viewport.width);
    await page.keyboard.press('Escape');await expect(details).toBeFocused();
    await search.clear();
    await expect(page.locator('.recent-jobs article[data-job-id]')).toHaveCount(10);
    await expect(page.getByRole('button', {name: 'Предыдущая страница истории', exact: true})).toBeDisabled();
    await page.getByText('Фильтры', {exact:true}).click();
    await page.getByLabel('Период создания').selectOption('7');
    await expect(page.locator('.recent-jobs article[data-job-id]')).toHaveCount(0);
    await page.getByLabel('Период создания').selectOption('30');
    await expect(page.locator('.recent-jobs article[data-job-id]')).toHaveCount(10);
    await page.getByRole('button', {name: 'Сбросить фильтры', exact: true}).click();
    await expect(page.getByLabel('Период создания')).toHaveValue('0');
    await noHorizontalOverflow(page);
    await page.getByLabel('Название документа задачи 1').fill('Synthetic preserved title');
    await page.getByRole('button',{name:'Добавить задачу',exact:true}).click();
    await page.getByLabel('Название документа задачи 2').fill('Synthetic second title');
    await page.getByRole('button',{name:'Удалить задачу 1',exact:true}).click();
    await page.getByRole('button',{name:'Отменить удаление задачи',exact:true}).click();
    await page.reload();
    await expect(page.getByLabel('Название документа задачи 1')).toHaveValue('Synthetic preserved title');
    await expect(page.getByLabel('Название документа задачи 2')).toHaveValue('Synthetic second title');
    await navigation.getByRole('button', {name: 'Подготовка аудио', exact: true}).click();
    await expect(page.getByText(/Копия результата сохранена в Google Drive/)).toBeVisible();
    await expect(page.getByRole('link', {name: 'Открыть в Google Drive'})).toBeVisible();
    await expect(page.getByText(/Исходники больше недоступны/)).toHaveCount(0);
    const menu = page.getByRole('button', {name: 'Другие действия: Сохранённая копия'});
    await menu.click(); await expect(page.getByRole('menuitem', {name: 'Использовать в новой обработке'})).toBeFocused();
    const menuBounds = await page.getByRole('menu').boundingBox();
    expect(menuBounds!.x).toBeGreaterThanOrEqual(0);
    expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(viewport.width);
    await page.keyboard.press('Escape'); await expect(menu).toBeFocused();
    await noHorizontalOverflow(page);
    await page.getByLabel('Автоматически сохранить копию в Google Drive').check();
    await page.getByRole('button', {name: 'Выбрать папку', exact: true}).click();
    const dialog = page.getByRole('dialog', {name: 'Выберите папку для результатов'});
    await expect(dialog).toBeVisible();
    const bounds = await dialog.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.height).toBeLessThanOrEqual(viewport.height);
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    await dialog.getByRole('button', {name: 'Отмена', exact: true}).click();
    await expect(page.getByRole('button', {name: 'Выбрать папку', exact: true})).toBeFocused();
    await navigation.getByRole('button', {name:'Настройки', exact:true}).click();
    await page.getByRole('button', {name:'Аккаунт и безопасность', exact:true}).click();
    const settingsTabs = page.locator('.settings-section-tabs');
    await expect(settingsTabs.getByRole('tab')).toHaveCount(6);
    if (viewport.width <= 900) {
      expect((await settingsTabs.boundingBox())!.height).toBeLessThan(100);
      expect(new Set(await settingsTabs.getByRole('tab').evaluateAll(nodes =>
        nodes.map(node => Math.round(node.getBoundingClientRect().top)))).size).toBe(1);
    }
    await page.getByText('Журнал безопасности', {exact:true}).click();
    await page.getByRole('link', {name:'Открыть полный журнал', exact:true}).click();
    await expect(page).toHaveURL(/\/settings\/diagnostics#security-audit-title$/);
    await expect(page.locator('#security-audit-title')).toBeFocused();
    await expect(page.locator('#security-audit-title').locator('..').locator('..')).toHaveAttribute('open', '');
    for (const label of ['Подключения', 'Уведомления', 'Файлы и хранилище', 'Оформление', 'Для поддержки', 'Аккаунт']) {
      if (viewport.width <= 600 && !await settingsTabs.isVisible()) {
        await expect(page.locator('.compact-settings-actions:visible')).toHaveCount(1);
        await page.getByRole('button', {name:'К настройкам', exact:true}).click();
        await page.getByRole('button', {name:'Аккаунт и безопасность', exact:true}).click();
      }
      await settingsTabs.getByRole('tab', {name:label, exact:true}).click();
      if (viewport.width <= 600 && ['Файлы и хранилище','Для поддержки'].includes(label)) {
        await expect(settingsTabs).toBeHidden();
        await expect(page.locator('.compact-settings-actions:visible button')).toHaveCount(2);
      } else await expect(settingsTabs.getByRole('tab', {name:label, exact:true})).toHaveAttribute('aria-selected', 'true');
      await noHorizontalOverflow(page);
    }
    for (const mode of ['live', 'maintenance']) {
      await page.goto(`/transcriptions?mode=${mode}`);
      const tabName = mode === 'live' ? /В реальном времени|Вживую/ : 'Документы';
      await expect(page.getByRole('tab', {name:tabName, exact:true})).toHaveAttribute('aria-selected', 'true');
      await page.reload();
      await expect(page.getByRole('tab', {name:tabName, exact:true})).toHaveAttribute('aria-selected', 'true');
      await navigation.getByRole('button', {name:'Обзор', exact:true}).click();
      await navigation.getByRole('button', {name:'Расшифровки', exact:true}).click();
      await expect(page.getByRole('tab', {name:tabName, exact:true})).toHaveAttribute('aria-selected', 'true');
      await page.getByRole('tab', {name:'Из записи', exact:true}).click();
      await page.goBack();
      await expect(page.getByRole('tab', {name:tabName, exact:true})).toHaveAttribute('aria-selected', 'true');
      await noHorizontalOverflow(page);
    }
    await page.screenshot({path: `../../.tmp/goal-audio-${viewport.width}.png`, fullPage: true});
  });
}

for (const viewport of [{width:390,height:844},{width:1440,height:900}]) {
  for (const online of [true, false]) test(`anonymous password recovery shows both screens at ${viewport.width}px online=${online}`, async ({page}) => {
    await page.addInitScript(value => Object.defineProperty(navigator, 'onLine', {configurable: true, value}), online);
    await page.setViewportSize(viewport);
    await fixtures(page);
    await page.route('**/api/auth/session', route => route.fulfill({status:401, json:{detail:'synthetic-no-session'}}));
    const requests: unknown[] = [];
    await page.route('**/api/auth/password-reset/request', route => {
      requests.push(route.request().postDataJSON());
      return requests.length === 1
        ? route.fulfill({status:429, headers:{'Retry-After':'75'}, json:{}})
        : route.fulfill({json:{accepted:true, delivery:'configured'}});
    });
    await page.goto('/#password-reset=' + 'r'.repeat(43));
    await expect(page.getByRole('heading',{name:'Новый пароль',level:1})).toBeFocused();
    await expect(page.getByText('Не меньше 12 символов.')).toBeVisible();
    await expect(page.getByRole('button',{name:'Сохранить новый пароль'})).toBeInViewport({ratio:1});
    await page.getByLabel('Новый пароль').fill('synthetic password fixture');
    await page.getByRole('button',{name:'Запросить новую ссылку'}).click();
    await expect(page.getByRole('heading',{name:'Сброс пароля',level:1})).toBeFocused();
    const email=page.getByRole('textbox',{name:'Почта',exact:true});
    await expect(email).toHaveValue('');
    await email.fill('synthetic@example.test');
    const send=page.getByRole('button',{name:'Отправить письмо',exact:true});
    await send.click();
    await expect(page.getByRole('alert')).toContainText('Попробуйте снова через 2 минуты');
    await send.click();
    await expect(page.getByRole('form',{name:'Восстановление доступа'}).getByRole('status')).toContainText('Если аккаунт существует');
    await expect(page.locator('.pwa-connectivity')).toBeVisible({visible: !online});
    expect(requests).toEqual([{email:'synthetic@example.test'},{email:'synthetic@example.test'}]);
    await noHorizontalOverflow(page);
    await page.getByRole('button',{name:'Вернуться ко входу',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Вход в VoiceOps Studio',level:1})).toBeVisible();
  });
}

test('a reset link is usable in an already authenticated browser without retaining the token in URL', async ({page}) => {
  await fixtures(page);
  const token = 'x'.repeat(43);
  await page.goto(`/#password-reset=${token}`);
  await expect(page.getByLabel('Новый пароль', {exact: true})).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await page.getByLabel('Новый пароль', {exact: true}).fill('Synthetic-new-password-123');
  await page.route('**/api/auth/password-reset/confirm', async route => {
    expect(route.request().postDataJSON()).toEqual({token, new_password: 'Synthetic-new-password-123'});
    await route.fulfill({json: {ok: true}});
  });
  await page.route('**/api/auth/session', route => route.fulfill({status: 401, json: {detail: 'Synthetic revoked session'}}));
  await page.getByRole('button', {name: 'Сохранить новый пароль', exact: true}).click();
  await expect(page.getByRole('button', {name: 'Войти', exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Забыли пароль?', exact: true})).toHaveCount(0);
  expect(await page.evaluate(() => window.location.hash)).toBe('');
});

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`manual speaker markup stays within the selected document at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    const profile = {
      id:'synthetic-profile',display_name:'Ольга',role:'Ведущая',active:true,
      created_at:'2026-10-11T12:00:00Z',updated_at:'2026-10-11T12:00:00Z',
    };
    const first = {id:'synthetic-speaker-1',label:'Speaker 1',sample_available:true,profile:null};
    const second = {...first,id:'synthetic-speaker-2',label:'Speaker 2',sample_available:false};
    let assignmentCount = 0;
    let sampleRequests = 0;
    let assigned = false;
    await page.route('**/api/speaker-profiles', route => route.fulfill({json:{profiles:[profile]}}));
    await page.route('**/api/jobs/synthetic-job-0', route => route.fulfill({
      json:{...history[0],diarization_enabled:true,speaker_identities:[assigned ? {...first,profile} : first, second],
        sources:[{id:'synthetic-input',project_id:project.id,original_filename:'synthetic.wav',mime_type:'audio/wav',
          source_type:'local_upload',upload_status:'uploaded',job_source_status:'queued',position:0,size_bytes:844,
          delete_reason:null,uploaded_at:profile.created_at,deleted_at:null,expires_at:null,
          created_at:profile.created_at,updated_at:profile.updated_at}]},
    }));
    await page.route('**/api/jobs/synthetic-job-0/speakers/*/sample', route => {
      sampleRequests += 1;
      expect(route.request().url()).toContain('/synthetic-speaker-1/');
      const wav = Buffer.alloc(844,128);
      wav.write('RIFF',0);
      wav.writeUInt32LE(836,4);
      wav.write('WAVEfmt ',8);
      wav.writeUInt32LE(16,16);
      wav.writeUInt16LE(1,20);
      wav.writeUInt16LE(1,22);
      wav.writeUInt32LE(8000,24);
      wav.writeUInt32LE(8000,28);
      wav.writeUInt16LE(1,32);
      wav.writeUInt16LE(8,34);
      wav.write('data',36);
      wav.writeUInt32LE(800,40);
      return route.fulfill({contentType:'audio/wav',body:wav,headers:{'cache-control':'no-store'}});
    });
    await page.route('**/api/jobs/synthetic-job-0/speakers/*/assignment', route => {
      assignmentCount += 1;
      expect(route.request().method()).toBe('PUT');
      expect(route.request().url()).toContain('/synthetic-speaker-1/');
      expect(route.request().postDataJSON()).toEqual({profile_id:profile.id});
      assigned = true;
      return route.fulfill({json:{speaker:{...first,profile},document_changed:true}});
    });
    await page.goto('/transcriptions?mode=history');
    const card = page.locator('article[data-job-id="synthetic-job-0"]');
    const open = card.getByRole('button',{name:'Показать результаты и детали',exact:true});
    await open.click();
    const detail = page.getByRole('dialog',{name:'Запись 1',exact:true});
    await detail.getByRole('button',{name:'Настроить имена спикеров'}).click();
    const editor = page.getByRole('dialog',{name:'Имена и роли спикеров',exact:true});
    await expect(editor.getByRole('heading',{name:'Разметка'})).toBeFocused();
    await expect(editor.getByRole('link',{name:'Открыть документ',exact:true})).toHaveCount(0);
    const speakers = editor.getByRole('combobox',{name:'Спикер',exact:true});
    await expect(speakers).toBeVisible();
    await speakers.selectOption(second.id);
    await expect(editor.getByText('Фрагмент записи недоступен.')).toBeVisible();
    await expect(editor.getByRole('button',{name:'Прослушать фрагмент'})).toHaveCount(0);
    await speakers.selectOption(first.id);
    const confirm = editor.getByRole('button',{name:'Подтвердить разметку'});
    await expect(confirm).toBeDisabled();
    await editor.getByRole('combobox',{name:'Профиль',exact:true}).selectOption(profile.id);
    const chosenProfile = editor.locator('.speaker-markup-profile');
    await expect(chosenProfile.getByText('Ольга',{exact:true})).toBeVisible();
    await expect(chosenProfile.getByText('Ведущая',{exact:true})).toBeVisible();
    expect(assignmentCount).toBe(0);
    await editor.getByRole('button',{name:'Прослушать фрагмент'}).click();
    await expect(editor.locator('audio')).toHaveAttribute('src',/^blob:/);
    await expect(confirm).toBeInViewport({ratio:1});
    await confirm.click();
    await expect(editor.getByText(/Имя и роль применены/)).toBeVisible();
    expect(assignmentCount).toBe(1);
    expect(sampleRequests).toBe(1);
    await noHorizontalOverflow(page);
    await editor.getByRole('button',{name:'Назад к документу'}).click();
    await expect(detail.getByRole('button',{name:'Настроить имена спикеров'})).toBeFocused();
    await expect(detail.locator('audio')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
  });
}

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`document maintenance preserves the folder and requires explicit apply at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    const connection = {
      connected:true,status:'active',google_email:'layout@example.test',scopes:'docs',
      connected_at:'2026-10-11T12:00:00Z',revoked_at:null,configured:true,
      account_match:true,scope_ready:true,ready:true,reconnect_required:false,
    };
    await page.route('**/api/google/maintenance/connection', route => route.fulfill({json:connection}));
    await page.route('**/api/transcript-maintenance/runs?*', route => route.fulfill({json:{run:null}}));
    const runId = '00000000-0000-4000-8000-000000000041';
    const applyId = '00000000-0000-4000-8000-000000000042';
    const timestamp = '2026-10-11T12:00:00Z';
    const run = {
      workflow:'standardization',status:'succeeded',current_stage:'completed',selection_mode:'folder_tree',
      target_name:'Мой диск',progress:{completed:2,total:2},error:null,created_at:timestamp,
      started_at:timestamp,finished_at:timestamp,
    };
    const item = {position:0,name:'Синтетический документ',source_creation_status:'authoritative',action:'standardize_document',reason_code:null};
    const unchanged = {position:1,name:'Изменённый документ',source_creation_status:'authoritative',action:'blocked',reason_code:'catalog_document_revision_changed'};
    const selection_summary = {google_document_count:2,nested_folder_count:0,skipped_non_document_count:0,pages_scanned:1,unreadable_document_count:0};
    const result = {workflow:'standardization',target_standard:'transcript_doc',selection_summary};
    let checks = 0;
    let applies = 0;
    await page.route('**/api/transcript-maintenance/standardization/dry-run', route => {
      checks += 1;
      expect(route.request().postDataJSON()).toMatchObject({folder_id:'synthetic-root',selection_mode:'folder_tree'});
      if (checks === 1) return route.fulfill({status:403,json:{detail:{reason:'catalog_google_reauthorization_required'}}});
      return route.fulfill({status:202,json:{...run,id:runId,operation:'dry_run',preview_run_id:null,
        result:{...result,operation:'dry_run',items:[{...item,standard_status:'outdated'}, {...unchanged,standard_status:'outdated'}],
          summary:{standardize_document_count:1,unchanged_count:0,blocked_count:1}}}});
    });
    await page.route('**/api/transcript-maintenance/standardization/apply', route => {
      applies += 1;
      expect(route.request().postDataJSON()).toMatchObject({confirm_apply:true,preview_run_id:runId});
      return route.fulfill({status:202,json:{...run,id:applyId,operation:'apply',preview_run_id:runId,
        result:{...result,operation:'apply',items:[{...item,outcome:'standardized'}, {...unchanged,outcome:'blocked'}],
          summary:{standardized_count:1,already_current_count:0,blocked_count:1}}}});
    });
    await page.goto('/transcriptions?mode=maintenance');
    const explanation = page.getByText('Чем отличаются операции', {exact: true});
    await explanation.click();
    await expect(page.getByText(/^Выберите один документ или папку с подпапками\./)).toBeVisible();
    await explanation.click();
    const operation = page.getByRole('region',{name:'Единое оформление'});
    await operation.getByRole('button',{name:'Выбрать папку',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'Выбрать эту папку',exact:true}).click();
    const check = operation.getByRole('button',{name:'Проверить документы'});
    await check.click();
    const access = page.getByRole('heading',{level:1,name:'Нужен доступ к Google Drive'});
    await expect(access).toBeFocused();
    await expect(page.getByRole('button',{name:'Сохранить список в Google Drive'})).toBeHidden();
    await expect(operation.getByRole('button',{name:'К подключениям'})).toBeVisible();
    expect(applies).toBe(0);
    await page.reload();
    await expect(check).toBeEnabled();
    await expect(operation.getByText(/Корневая папка/)).toContainText('Мой диск');
    expect(checks).toBe(1);
    await check.click();
    await expect(page.getByRole('heading',{level:1,name:'Результат проверки'})).toBeFocused();
    await expect(operation.getByText(/Проверяемая папка/)).toContainText('Мой диск');
    const apply = operation.getByRole('button',{name:'Обновить документы (1)',exact:true});
    await expect(apply).toBeEnabled();
    expect(applies).toBe(0);
    page.once('dialog', dialog => dialog.dismiss());
    await apply.click();
    expect(applies).toBe(0);
    page.once('dialog', dialog => dialog.accept());
    await apply.click();
    await expect(page.getByRole('heading',{level:1,name:'Обслуживание завершено'})).toBeFocused();
    await expect(operation.getByText('Изменённый документ',{exact:true})).toBeVisible();
    await expect(operation.getByText(/Документ изменился после проверки/)).toBeVisible();
    const results = operation.getByRole('region',{name:'Проверенные документы'});
    expect(await results.locator('.catalog-migration-table-wrap').evaluate(element =>
      element.scrollWidth <= element.clientWidth + 1,
    )).toBe(true);
    expect(applies).toBe(1);
    await noHorizontalOverflow(page);
    const back = operation.getByRole('button',{name:'К документам',exact:true});
    await expect(back).toBeInViewport({ratio:1});
    expect(await operation.evaluate(element => {
      const area = element.closest('.transcript-maintenance-panel')!;
      return Math.abs(area.getBoundingClientRect().width - element.getBoundingClientRect().width) < 2;
    })).toBe(true);
    await back.click();
    await expect(operation.getByRole('button',{name:'Сменить папку',exact:true})).toBeFocused();
    await expect(page.getByRole('heading',{level:1,name:'Оформление и список документов'})).toBeVisible();
    await page.getByRole('button',{name:'К истории',exact:true}).click();
    await expect(page).toHaveURL(/mode=history$/);
  });
}

test('manifest export confirms the chosen folder before saving JSON', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await fixtures(page);
  let exports = 0;
  await page.route('**/api/transcript-catalog/export', route => {
    exports += 1;
    expect(route.request().postDataJSON()).toEqual({folder_id:'synthetic-root'});
    return route.fulfill({json:{ok:true,entry_count:2,web_view_url:'https://drive.google.com/file/d/synthetic-manifest/view'}});
  });
  await page.goto('/transcriptions?mode=maintenance');
  const trigger = page.getByRole('button',{name:'Сохранить список в Google Drive'});
  const choose = async () => {
    await trigger.click();
    await page.getByRole('dialog').getByRole('button',{name:'Выбрать эту папку',exact:true}).click();
    await expect(page.getByRole('heading',{level:1,name:'Список документов для Google Drive'})).toBeFocused();
  };
  await choose();
  await expect(page.getByRole('region',{name:'Список документов для Google Drive',exact:true}).getByText('Мой диск')).toBeVisible();
  await expect(page.getByText(/Тексты расшифровок и ключи в файл не входят/)).toBeVisible();
  expect(exports).toBe(0);
  await page.getByRole('button',{name:'Назад',exact:true}).click();
  await expect(trigger).toBeFocused();
  expect(exports).toBe(0);
  await choose();
  const save = page.getByRole('button',{name:'Сохранить список в Google Drive',exact:true});
  await expect(save).toBeInViewport({ratio:1});
  await save.click();
  await expect(page.getByRole('link',{name:'Открыть сохранённый список',exact:true})).toHaveAttribute(
    'href','https://drive.google.com/file/d/synthetic-manifest/view',
  );
  await expect(page.getByText(/Записей: 2/)).toBeVisible();
  await expect(save).toHaveCount(0);
  expect(exports).toBe(1);
  await noHorizontalOverflow(page);
});

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`history review reconfirms an unchanged selection at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    let authorized = false;
    let hidden = false;
    const attempts: unknown[] = [];
    let projectWideClears = 0;
    const activeJob = {...history[0], id:'synthetic-active', title:'Активная запись', status:'processing', primary_output_url:undefined, terminal_dismissed_at:null};
    await page.route('**/api/projects/*/jobs*', route => route.fulfill({
      json:{jobs:[activeJob, ...history.filter(job => !hidden || job.id !== history[0].id)], next_cursor:null},
    }));
    await page.route('**/api/projects/*/history/clear', route => {
      projectWideClears++;
      return route.abort();
    });
    await page.route('**/api/projects/*/history/hide', route => {
      attempts.push(route.request().postDataJSON());
      if (!authorized) return route.fulfill({status:403,json:{detail:{reason:'recent_reauthentication_required'}}});
      hidden = true;
      return route.fulfill({json:{ok:true,selected_job_count:1,hidden_job_count:1}});
    });
    await page.route('**/api/auth/reauth', route => {
      expect(route.request().postDataJSON()).toEqual({password:'synthetic-only'});
      authorized = true;
      return route.fulfill({json:{ok:true}});
    });
    await page.goto('/transcriptions?mode=history');
    const historyTab = page.getByRole('tab',{name:'История',exact:true});
    await expect(historyTab).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('checkbox',{name:'Выбрать «Активная запись»',exact:true})).toHaveCount(0);
    await page.getByRole('checkbox',{name:'Выбрать «Запись 1»',exact:true}).check();
    const openReview = page.getByRole('button',{name:'Очистить выбранное · 1',exact:true});
    await openReview.click();
    const title = page.getByRole('heading',{level:1,name:'Очистить выбранные записи?'});
    const review = page.getByRole('region',{name:'Очистить выбранные записи?'});
    await expect(title).toBeVisible();
    await expect(page.getByText('Выбрано записей: 1 из 12.')).toBeVisible();
    await expect(review.getByRole('listitem')).toContainText('Запись 1');
    await expect(review.getByText('Внешние документы сохранятся')).toBeVisible();
    const cancel = review.getByRole('button',{name:'Отмена',exact:true});
    const confirm = review.getByRole('button',{name:'Удалить выбранное · 1',exact:true});
    await expect(cancel).toBeFocused();
    await expect(confirm).toBeInViewport({ratio:1});
    expect(await confirm.evaluate(button => innerHeight - button.getBoundingClientRect().bottom)).toBeLessThanOrEqual(24);
    await expect(page.locator('.transcription-analytics')).toBeHidden();
    await noHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(openReview).toBeFocused();
    expect(attempts).toHaveLength(0);
    await openReview.click();
    await confirm.click();
    const password = review.getByLabel('Пароль',{exact:true});
    await expect(password).toBeFocused();
    await expect(confirm).toHaveCount(0);
    await password.fill('synthetic-only');
    await review.getByRole('button',{name:'Подтвердить личность',exact:true}).click();
    await expect(review.getByText(/Личность подтверждена/)).toBeVisible();
    await expect(cancel).toBeFocused();
    expect(attempts).toHaveLength(1);
    await confirm.click();
    await expect(page.getByText(/История обновлена. Удалено из журнала: 1/)).toBeVisible();
    await expect(page.locator('#history-results-heading')).toBeFocused();
    const expected = {confirm_clear:true,job_ids:[history[0].id]};
    expect(attempts).toEqual([expected,expected]);
    expect(projectWideClears).toBe(0);
    await page.reload();
    await expect(page.getByRole('heading',{level:1,name:'История расшифровок'})).toBeVisible();
    await expect(page.getByRole('checkbox',{name:'Выбрать «Запись 2»',exact:true})).toBeVisible();
    await expect(page.getByRole('checkbox',{name:'Выбрать «Запись 1»',exact:true})).toHaveCount(0);
  });
}

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`Yandex folder picker remains usable and returns focus at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    const folder = {path:'disk:/', name:'Мой диск', is_folder:true, fingerprint:'f'.repeat(64), mime_type:null, size_bytes:null, modified:null};
    await page.route('**/api/yandex/resources/list', route => {
      const items=[...Array.from({length:20},(_,i)=>({...folder,path:`disk:/Folder${i}`,name:`Длинное название папки ${i} ${'результаты '.repeat(12)}`})),
        ...(route.request().postDataJSON().folders_only ? [] : [{...folder,path:'disk:/recording.mp4',name:'recording.mp4',is_folder:false,mime_type:'video/mp4',size_bytes:1234}])];
      return route.fulfill({json:{folder,items,next_offset:null}});
    });
    await page.route('**/api/yandex/resources/select', route => route.fulfill({json:{...folder,id:'6f5d76f9-1ced-44a4-abf5-9ff96092687e'}}));
    await page.route('**/api/projects/*/output-folders/yandex-disk/verify', route => route.fulfill({json:{name:'Мой диск',web_view_url:'https://disk.yandex.ru/client/disk/',provider:'yandex_disk'}}));
    await page.goto('/transcriptions');
    const trigger=page.getByRole('button',{name:'Выбрать папку Яндекс Диска для задачи 1',exact:true});
    await trigger.click();
    const dialog=page.getByRole('dialog',{name:'Выберите папку результата на Яндекс Диске',exact:true});
    await expect(dialog.getByRole('button',{name:'Выбрать эту папку'})).toBeEnabled();
    await noHorizontalOverflow(page);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth+1)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await dialog.getByRole('button',{name:'Выбрать эту папку'}).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Яндекс Диск · DOCX',{exact:false})).toBeVisible();
    await noHorizontalOverflow(page);
    expect(await page.evaluate(()=>Object.values(sessionStorage).some(value=>value.includes('"provider":"yandex_disk"')))).toBe(true);
    for (const name of ['Из Яндекс Диска','Папка Яндекс Диска','Выбрать папку Яндекс Диска для задачи 1']) {
      await page.getByRole('button',{name,exact:true}).first().click();
      const picker=page.locator('.yandex-disk-picker-dialog');
      await expect(picker.locator('.google-drive-folder-list')).toBeVisible();
      const footer=picker.locator('footer');
      for (const button of await footer.getByRole('button').all()) {
        await expect(button).toBeInViewport({ratio:1});
      }
      const geometry=await picker.evaluate(element=>{
        const rect=(selector:string)=>element.querySelector(selector)!.getBoundingClientRect();
        const header=rect('header'), toolbar=rect('.yandex-disk-picker-toolbar'), navigation=rect('nav'), body=rect('.yandex-disk-picker-content'), footer=rect('footer');
        const list=element.querySelector('.yandex-disk-picker-content')!;
        return {ordered:header.bottom<=navigation.top+1 && navigation.bottom<=toolbar.top+1 && toolbar.bottom<=body.top+1 && body.bottom<=footer.top+1,
          bodyHeight:body.height,scrollable:list.scrollHeight>list.clientHeight,inside:element.getBoundingClientRect().top>=0 && element.getBoundingClientRect().bottom<=innerHeight+1,
          noOverflow:element.scrollWidth<=element.clientWidth+1};
      });
      expect(geometry).toMatchObject({ordered:true,scrollable:true,inside:true,noOverflow:true});
      expect(geometry.bodyHeight).toBeGreaterThan(100);
      const content=picker.locator('.yandex-disk-picker-content');
      await content.evaluate(element=>{element.scrollTop=element.scrollHeight;});
      await expect(picker.locator('.google-drive-folder-row').last()).toBeInViewport({ratio:1});
      for (const button of await footer.getByRole('button').all()) {
        await expect(button).toBeInViewport({ratio:1});
      }
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
    }
  });
}


for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`deep Google Drive path keeps dialog actions visible at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    const folderName = (index: number) => `Уровень ${index} · ${'Длинное название папки '.repeat(6).trim()}`;
    await page.route('https://www.googleapis.com/drive/v3/**', route => {
      const url = new URL(route.request().url());
      const headers = {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization',
        'access-control-allow-methods': 'GET, OPTIONS',
      };
      const folder = (id: string, name: string) => ({
        id, name, mimeType: 'application/vnd.google-apps.folder', capabilities: {canAddChildren: true},
      });
      if (route.request().method() === 'OPTIONS') return route.fulfill({status: 204, headers});
      if (url.pathname.endsWith('/files/root')) return route.fulfill({headers, json: folder('root', 'Мой диск')});
      if (url.pathname.endsWith('/drives')) return route.fulfill({headers, json: {drives: []}});
      const parent = (url.searchParams.get('q') || '').match(/'(root|depth-\d+)' in parents/)?.[1];
      const next = parent === 'root' ? 1 : Number(parent?.split('-')[1]) + 1;
      const files = next >= 1 && next <= 8 ? [folder(`depth-${next}`, folderName(next))] : [];
      return route.fulfill({headers, json: {files}});
    });
    await page.goto('/transcriptions');
    const trigger = page.getByRole('button', {name:'Выбрать папку результата для задачи 1'});
    await trigger.click();
    const picker = page.getByRole('dialog', {name:'Выберите папку для результатов'});
    const path = picker.getByRole('navigation', {name:'Путь'});
    const choose = picker.getByRole('button', {name:'Выбрать эту папку'});
    for (let index = 1; index <= 8; index++) {
      await picker.getByRole('button', {name:`Открыть папку «${folderName(index)}»`}).click();
      await expect(path.locator('[aria-current="page"]')).toBeFocused();
    }
    await expect(path.locator('[aria-current="page"]')).toHaveAttribute('title', folderName(8));
    await expect(choose).toBeInViewport({ratio:1});
    await expect(picker.getByRole('button', {name:'Отмена'})).toBeInViewport({ratio:1});
    await noHorizontalOverflow(page);
    expect(await path.evaluate(element => {
      const container = element.getBoundingClientRect();
      const current = element.querySelector('[aria-current="page"]')!.getBoundingClientRect();
      return container.height < 80 && element.scrollLeft > 0 && current.right <= container.right;
    })).toBe(true);
    await page.keyboard.press('Shift+Tab');
    await expect(path.getByRole('button', {name:folderName(7)})).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}

test('Yandex selection can be reviewed across folders on mobile', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await fixtures(page);
  const root = {path:'disk:/', name:'Мой диск', is_folder:true, fingerprint:'f'.repeat(64), mime_type:null, size_bytes:null, modified:null};
  const child = {...root, path:'disk:/Ноябрь', name:'Ноябрь'};
  const first = {...root, name:'Первая запись.wav', path:'disk:/Первая запись.wav', is_folder:false, mime_type:'audio/wav', size_bytes:4096};
  const second = {...first, name:'Вторая запись.wav', path:'disk:/Ноябрь/Вторая запись.wav'};
  await page.route('**/api/yandex/resources/list', route => {
    const atRoot = route.request().postDataJSON().path === root.path;
    return route.fulfill({json:{folder:atRoot ? root : child, items:atRoot ? [first, child] : [second], next_offset:null}});
  });
  let registrations = 0;
  await page.route('**/api/yandex/resources/select', route => {
    registrations += 1;
    return route.abort();
  });
  await page.goto('/transcriptions');
  await page.getByRole('button', {name:'Из Яндекс Диска', exact:true}).first().click();
  const picker = page.getByRole('dialog', {name:'Выберите записи на Яндекс Диске'});
  await picker.getByRole('button', {name:/Первая запись/}).click();
  await picker.getByRole('button', {name:/Ноябрь.*Открыть/}).click();
  await picker.getByRole('button', {name:/Вторая запись/}).click();
  const selection = picker.locator('summary').filter({hasText:'Выбранные файлы'});
  await expect(selection).toHaveText('Выбранные файлы (2)');
  await selection.focus();
  await expect(selection.locator('..')).toHaveAttribute('open', '');
  await page.keyboard.press('Enter');
  await expect(selection.locator('..')).not.toHaveAttribute('open', '');
  await page.keyboard.press('Enter');
  await expect(picker.getByRole('button', {name:'Выбрать файлы (2)'})).toBeInViewport({ratio:1});
  const remove = picker.getByRole('button', {name:'Убрать файл «Первая запись.wav»'});
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(selection).toBeFocused();
  await expect(picker.getByRole('button', {name:'Выбрать файлы (1)'})).toBeInViewport({ratio:1});
  await expect(picker.getByRole('button', {name:'Отмена'})).toBeInViewport({ratio:1});
  await expect(picker.getByRole('button', {name:'Убрать файл «Вторая запись.wav»'})).toBeVisible();
  await noHorizontalOverflow(page);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  expect(registrations).toBe(0);
});

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`local PC settings preserve usable actions and one-time keys at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    const now = new Date().toISOString();
    const makeDevice = (index: number, label: string, runtime_status: string, online = true) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12,'0')}`, label,
      credential_revision: 1, online, ready: online && runtime_status === 'ready', runtime_status,
      runtime_version: '0.2.0+nightly.66d50d9', model: 'NVIDIA-Nemotron-3.5-Transcribe-30B-A4B',
      last_seen_at: online ? now : new Date(Date.now()-120000).toISOString(), revoked_at: null,
    });
    let devices = [makeDevice(1,'Desktop'.repeat(11)+'PC','ready'), makeDevice(2,'Без модели','model_missing'),
      makeDevice(3,'Без обработчика','runtime_missing'), makeDevice(4,'Отключённый ПК','unknown',false)];
    const token = `vs-local.00000000-0000-4000-8000-000000000005.${'A'.repeat(43)}`;
    let pairings = 0;
    const installerDigest = '1'.repeat(64);
    await page.route('**/api/local-execution/companion-release', route => route.fulfill({
      json: {version:'0.1.2',sha256:installerDigest,bytes:137883537,signed:false},
    }));
    await page.route('**/api/local-execution/devices', async route => {
      if (route.request().method() === 'POST') {
        pairings++;
        const body = route.request().postDataJSON();
        expect(body.label).toBe('Тестовый компьютер');
        expect(body.creation_key).toMatch(/^[a-f0-9-]{36}$/);
        const device = makeDevice(5,body.label,'unknown',false);
        devices = [...devices,device];
        await route.fulfill({json:{device,pairing_token:token}});
      } else await route.fulfill({json:{devices}});
    });
    await page.goto('/settings/connections');
    const panel = page.getByRole('article').filter({has:page.getByRole('heading',{name:'Локальные модели на Windows'})});
    await expect(panel.getByRole('link',{name:'Скачать установщик Windows'})).toHaveAttribute(
      'href', `/api/local-execution/companion-release/${installerDigest}/download`);
    await expect(panel.getByText(installerDigest,{exact:true})).toBeVisible();
    await expect(panel.getByText('Готов к работе',{exact:true})).toBeVisible();
    await expect(panel.getByText('Файлы модели не найдены',{exact:true})).toBeVisible();
    await expect(panel.getByText('Обработчик не найден',{exact:true})).toBeVisible();
    await expect(panel.getByText('Компьютер не на связи',{exact:true})).toBeVisible();
    await noHorizontalOverflow(page);
    const actions = panel.getByRole('button',{name:'Действия компьютера Без модели',exact:true});
    await actions.focus(); await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem',{name:'Отозвать доступ',exact:true})).toBeVisible();
    await page.keyboard.press('Escape'); await expect(actions).toBeFocused();
    await actions.click(); await page.getByRole('menuitem',{name:'Отозвать доступ',exact:true}).click();
    const confirm = page.getByRole('dialog',{name:'Отозвать доступ «Без модели»?'});
    await expect(confirm).toBeVisible(); await noHorizontalOverflow(page);
    await page.keyboard.press('Escape'); await expect(confirm).not.toBeVisible();
    await expect(actions).toBeFocused();
    const computerName = panel.getByLabel('Название компьютера',{exact:true});
    await expect(computerName).toBeHidden();
    const manualSetup = panel.getByText('Ручная настройка существующего обработчика',{exact:true});
    await manualSetup.focus();
    await page.keyboard.press('Enter');
    await expect(computerName).toBeVisible();
    await computerName.fill('Тестовый компьютер');
    await panel.getByRole('button',{name:'Создать ключ для ручного подключения',exact:true}).click();
    const secret = panel.getByLabel('Ключ подключения',{exact:true});
    await expect(secret).toHaveAttribute('type','password'); await expect(secret).toHaveValue(token);
    await noHorizontalOverflow(page);
    expect(await page.evaluate(value => [...Object.values(localStorage),...Object.values(sessionStorage)].some(item=>item.includes(value)),token)).toBe(false);
    await panel.getByRole('button',{name:'Скрыть ключ',exact:true}).click();
    await expect(secret).toHaveCount(0);
    await page.reload();
    await expect(panel.getByRole('button',{name:'Действия компьютера Тестовый компьютер',exact:true})).toBeVisible();
    await expect(secret).toHaveCount(0); expect(pairings).toBe(1);
    await noHorizontalOverflow(page);
  });
}

test('Narrow navigation keeps Russian labels and keyboard focus within the controls', async ({page}) => {
  await fixtures(page);
  await page.goto('/');
  const navigation = page.getByRole('navigation', {name: 'Основная навигация'});
  const audio = navigation.getByRole('button', {name: 'Подготовка аудио'});
  const transcriptions = navigation.getByRole('button', {name: 'Расшифровки'});
  for (const width of [320, 390]) {
    await page.setViewportSize({width, height: 740});
    const fits = await navigation.getByRole('button').evaluateAll(nodes => nodes.every(node =>
      node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight));
    expect(fits).toBe(true);
    await audio.focus();
    await page.keyboard.press('Tab');
    await expect(transcriptions).toBeFocused();
    await noHorizontalOverflow(page);
  }
});

for (const viewport of [{width: 390, height: 844}, {width: 768, height: 1024}, {width: 1280, height: 720}]) {
  test(`Companion opens offline device and installer details ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await fixtures(page);
    const installer = Buffer.from('synthetic installer fixture');
    const digest = createHash('sha256').update(installer).digest('hex');
    await page.route('**/api/local-execution/companion-release', route => route.fulfill({
      json: {version: '0.1.9', sha256: digest, bytes: installer.length, signed: false},
    }));
    await page.route(`**/api/local-execution/companion-release/${digest}/download`, route => route.fulfill({
      headers: {'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="VoiceOpsCompanion-Setup-fixture.bin"'},
      body: installer,
    }));
    await page.route('**/api/local-execution/devices', route => route.fulfill({json: {devices: [{
      id: '00000000-0000-4000-8000-000000000001', label: 'Домашний ПК', credential_revision: 1,
      online: false, ready: false, runtime_status: 'unknown', runtime_version: '0.1.9',
      model: null, last_seen_at: '2026-11-26T15:12:00Z', revoked_at: null,
    }]}}));
    await page.goto('/settings/devices');
    const listHeading = page.getByRole('heading', {name: 'Windows Companion', level: 1});
    await page.getByRole('button', {name: 'Открыть состояние компьютера Домашний ПК'}).click();
    const offlineHeading = page.getByRole('heading', {name: 'Домашний ПК', exact: true, level: 1});
    await expect(offlineHeading).toBeFocused();
    await expect(page.getByRole('heading', {name: 'Компьютер не на связи'})).toBeVisible();
    await expect(page.locator('time')).toHaveAttribute('datetime', '2026-11-26T15:12:00Z');
    await noHorizontalOverflow(page);
    await page.getByRole('button', {name: 'К списку компьютеров'}).click();
    await expect(listHeading).toBeFocused();
    const pending = page.waitForEvent('download');
    await page.getByRole('link', {name: 'Скачать установщик Windows'}).click();
    const file = await pending;
    expect(file.suggestedFilename()).toBe('VoiceOpsCompanion-Setup-fixture.bin');
    expect(readFileSync(await file.path())).toEqual(installer);
    await file.delete();
    const downloadHeading = page.getByRole('heading', {name: 'Скачивание установщика', level: 1});
    await expect(downloadHeading).toBeFocused();
    await expect(page.locator('.companion-file-details code')).toHaveText(digest);
    await expect(page.locator('.companion-focused-card').getByText('Установщик без цифровой подписи', {exact:true})).toBeVisible();
    await noHorizontalOverflow(page);
    await page.getByRole('button', {name: 'К сведениям о файле'}).click();
    await expect(page.getByRole('heading', {name: 'Сведения об установщике', level: 1})).toBeFocused();
    await expect(page.getByRole('link', {name: 'Скачать установщик Windows'})).toHaveAttribute('href',
      `/api/local-execution/companion-release/${digest}/download`);
    await page.getByRole('button', {name: 'К списку компьютеров'}).click();
    await expect(listHeading).toBeFocused();
  });
}

for (const viewport of [{width:390,height:844},{width:768,height:1024},{width:1280,height:720}]) {
  test(`Parakeet profile prepares an exact local draft without starting transcription ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme: viewport.width === 768 ? 'dark' : 'light'});
    await fixtures(page);
    const model = 'parakeet-tdt-0.6b-v3.q8_0';
    const revision = '541d1f99c6b0c3cd0b11a95167540bb8edefd82b';
    const prior = 'b'.repeat(40);
    const device = '00000000-0000-4000-8000-000000000004';
    const title = 'Parakeet TDT 0.6B v3';
    const sideEffects: string[] = [];
    await page.route('**/api/local-execution/devices', route => route.fulfill({json:{devices:[{
      id:device, label:'Рабочий ПК', credential_revision:1, online:true, ready:true, runtime_status:'ready',
      runtime_version:'0.1.9', model, model_revision:revision, last_seen_at:new Date().toISOString(), revoked_at:null,
    }]}}));
    await page.route('**/api/local-execution/devices/*/inventory', route => route.fulfill({json:{inventory:{
      cpu:'Synthetic CPU', cpu_threads:8, ram_bytes:16 * 1073741824, disk_free_bytes:12 * 1073741824,
      gpus:[], execution:['cpu'], installed:[model], probes:[],
      model_versions:[{model, revision, verified:true, probe:{model,audio_seconds:60,elapsed_seconds:8}},
        {model, revision:prior, verified:true, probe:null}],
    }}}));
    await page.route('**/api/local-execution/catalog?*', route => route.fulfill({json:{items:[{
      id:'nvidia/parakeet-tdt-0.6b-v3', source_url:'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3',
      hub_revision:revision, license:'cc-by-4.0', access:'public', languages:['ru','en'], downloads:10, likes:1,
      studio:{name:title, model, revision, languages:['ru','en'], diarization:false, word_timestamps:true, download_bytes:713975456},
    }],next_cursor:null}}));
    await page.route('**/api/projects/*/jobs/batch*', route => { sideEffects.push(route.request().url()); return route.abort(); });
    await page.route('**/api/local-execution/devices/*/model-install', route => { sideEffects.push(route.request().url()); return route.abort(); });
    await page.goto('/settings/devices');
    await page.getByRole('button',{name:'Каталог моделей',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Каталог моделей',level:1})).toBeFocused();
    await expect(page.getByRole('searchbox',{name:'Название модели'})).toBeInViewport({ratio:1});
    await expect(page.getByRole('combobox',{name:'Сортировка'})).toBeInViewport({ratio:1});
    await expect(page.getByRole('checkbox',{name:'Проверены на этом ПК'})).toBeInViewport({ratio:1});
    await expect(page.getByRole('button',{name:'Найти модели'})).toBeInViewport({ratio:1});
    await page.getByText('Дополнительные параметры',{exact:true}).click();
    await page.getByRole('combobox',{name:'Компьютер для подбора'}).selectOption(device);
    await page.getByRole('button',{name:'Найти модели'}).click();
    const item = page.getByRole('button',{name:title,exact:true});
    await item.click();
    const heading = page.getByRole('heading',{name:title,level:1});
    await expect(heading).toBeFocused();
    await expect(page.getByRole('region',{name:'Совместимость'}).getByText('60.0 с аудио за 8.0 с')).toBeVisible();
    await expect(page.getByRole('button',{name:'Использовать в транскрипции'})).toBeInViewport();
    await noHorizontalOverflow(page);
    await page.getByRole('button',{name:'К каталогу'}).click();
    await expect(item).toBeFocused();
    const modelMenu = page.getByRole('button',{name:`Действия модели: ${title}`});
    await modelMenu.click();
    await page.getByRole('menuitem',{name:'Управление версиями'}).click();
    await expect(page.getByRole('region',{name:'Управление версиями'}).getByText(prior.slice(0,12))).toBeVisible();
    const use = page.getByRole('button',{name:'Использовать в транскрипции'});
    await expect(use).toBeEnabled();
    await use.click();
    await expect(page).toHaveURL(/\/transcriptions/);
    await expect(page.getByRole('combobox',{name:'Компьютер для распознавания'})).toHaveValue(device);
    await expect(page.getByText(/Parakeet поддерживает выбранный фрагмент до 24 минут/)).toBeVisible();
    expect(sideEffects).toEqual([]);
  });
}

test('Live caption popup displays only its own channel and project', async ({page}) => {
  await fixtures(page);
  await page.goto('/transcriptions');
  await page.getByRole('tab', {name: /В реальном времени|Вживую/}).click();
  await page.getByText('Субтитры и внешние получатели', {exact: true}).click();
  const popupPending = page.waitForEvent('popup');
  await page.getByRole('button', {name: 'Открыть окно субтитров'}).click();
  const popup = await popupPending;
  await expect(popup.getByText('Ожидаем Live-субтитры…')).toBeVisible();
  const {hash, searchParams} = new URL(popup.url());
  const projectId = searchParams.get('project');
  expect(projectId).toBeTruthy();
  await page.evaluate(({overlayId, projectId}) => {
    const own = new BroadcastChannel('studio-realtime-captions-v2:' + overlayId);
    const other = new BroadcastChannel('studio-realtime-captions-v2:other');
    const message = {kind: 'caption', project_id: projectId, committed: ['Тестовый текст'], partial: '', emitted_at: new Date().toISOString()};
    other.postMessage({...message, committed: ['Другой канал']});
    own.postMessage({...message, project_id: 'unrelated-project', committed: ['Другой проект']});
    own.postMessage(message);
    own.close();
    other.close();
  }, {overlayId: hash.slice(1), projectId});
  await expect(popup.locator('.realtime-overlay-caption')).toHaveText('Тестовый текст');
  await expect(popup.getByText('Другой канал')).toHaveCount(0);
  await expect(popup.getByText('Другой проект')).toHaveCount(0);
});

for (const online of [true, false]) test(`primary controls remain in the first 390×600 view online=${online}`, async ({page}) => {
  await page.addInitScript(value => Object.defineProperty(navigator, 'onLine', {configurable: true, value}), online);
  await page.setViewportSize({width: 390, height: 600});
  await fixtures(page);
  await page.goto('/transcriptions');
  const nav = page.getByRole('button', {name: 'Расшифровки', exact: true});
  await expect(nav).toHaveAttribute('aria-current', 'page');
  expect(await nav.evaluate(node => getComputedStyle(node, '::before').content)).toBe('none');
  const source = page.getByRole('combobox', {name: 'Существующий файл для задачи 1'});
  await expect(source).toBeInViewport({ratio: 1});
  const destination = page.getByRole('button', {name: 'Выбрать папку результата для задачи 1'});
  await expect(destination).toBeInViewport({ratio: 1});
  await expect.poll(async () => {
    const [folderBounds, footerBounds] = await Promise.all([destination.boundingBox(), page.locator('.batch-edit-footer').boundingBox()]);
    return folderBounds !== null && footerBounds !== null && folderBounds.y + folderBounds.height <= footerBounds.y;
  }).toBe(true);
  await expect(page.getByRole('button', {name: /Проверить задачи/})).toBeInViewport({ratio: 1});
  await noHorizontalOverflow(page);

  await page.goto('/transcriptions?mode=live');
  await expect(page.getByRole('button', {name: 'Захват', exact: true})).toBeInViewport({ratio: 1});
  await expect(page.getByRole('button', {name: 'Провайдер и язык', exact: true})).toBeInViewport({ratio: 1});
  await expect(page.getByRole('button', {name: 'Начать расшифровку', exact: true})).toBeInViewport({ratio: 1});
  await noHorizontalOverflow(page);
});

test('Composer actions and validation remain reachable in a short mobile viewport', async ({page}) => {
  await page.addInitScript(() => sessionStorage.setItem('studio-form-draft:v1:batch:synthetic-layout', JSON.stringify({rows: [{
    id: 'synthetic-row', source_id: '', output_folder: {folder_id: 'synthetic-root', name: 'Мой диск'}, segmentation_enabled: true,
    segments: [{id: 'synthetic-segment', title: '', start_boundary: '0:00', end_boundary: '', ends_at_source_end: true, output_folder: null}],
  }]})));
  await page.setViewportSize({width: 390, height: 844});
  await fixtures(page);
  await page.goto('/transcriptions');
  const field = page.getByRole('textbox', {name: 'Название фрагмента 1 задачи 1'});
  await field.evaluate(node => node.scrollIntoView({block: 'center'}));
  await field.focus();
  await page.setViewportSize({width: 390, height: 365});
  await expect.poll(async () => {
    const [input, footer] = await Promise.all([field.boundingBox(), page.locator('.composer-footer').boundingBox()]);
    return input !== null && footer !== null && input.y + input.height <= footer.y;
  }).toBe(true);
  await expect(field).toBeFocused();
  const viewport = page.locator('meta[name="viewport"]');
  await expect(viewport).toHaveAttribute('content', /interactive-widget=resizes-content/);
  const footer = page.locator('.composer-footer');
  const check = footer.getByRole('button', {name: /Проверить задачи/});
  await check.scrollIntoViewIfNeeded();
  await expect(check).toBeInViewport({ratio: 1});
  await expect(check).toBeDisabled();
  const message = footer.getByText(/Добавьте|выберите/i).first();
  await expect(message).toBeVisible();
  await noHorizontalOverflow(page);
});

for (const viewport of [{width: 390, height: 844}, {width: 768, height: 1024}, {width: 1280, height: 720}]) {
  test(`Live saved session export uses confirmed timing and clears only the selected draft ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date('2026-10-12T12:00:00Z'));
    await fixtures(page);
    const sessionId = 'synthetic_live_session_01';
    const otherId = 'synthetic_live_session_02';
    const timed = {client_session_id: sessionId, revision: 3, updated_at: '2026-10-12T10:02:00Z',
      expires_at: '2026-10-15T10:02:00Z', partial: '', committed_segments: ['Проверка согласованной сессии.'],
      segment_metadata: [{id: 'speech.1', session_id: sessionId, start_seconds: 14, end_seconds: 17, speaker: 1}]};
    const other = {client_session_id: otherId, revision: 2, updated_at: '2026-10-12T09:00:00Z',
      expires_at: '2026-10-15T09:00:00Z', partial: '', committed_segments: ['Другая локальная запись.'], segment_metadata: [null]};
    const summary = (session: typeof timed | typeof other) => ({
      client_session_id: session.client_session_id, revision: session.revision, updated_at: session.updated_at,
      committed_segment_count: session.committed_segments.length, committed_character_count: session.committed_segments[0].length,
      partial_character_count: 0,
    });
    const deleted: string[] = [];
    let failedClear = true;
    let capabilityRequests = 0;
    await page.route('**/api/projects/*/realtime/capability', route => {
      capabilityRequests++;
      return route.abort();
    });
    await page.route('**/api/projects/*/realtime/drafts?*', route =>
      route.fulfill({json: {sessions: (deleted.length === 0 ? [timed, other] : [other]).map(summary), next_cursor: null}}));
    await page.route(`**/api/projects/*/realtime/drafts/${sessionId}`, async route => {
      if (route.request().method() !== 'DELETE') return route.fulfill({json: {draft: timed}});
      if (failedClear) return route.fulfill({status: 503, json: {detail: 'synthetic_unavailable'}});
      deleted.push(sessionId);
      await route.fulfill({json: {ok: true}});
    });
    await page.route(`**/api/projects/*/realtime/drafts/${otherId}`, route => route.fulfill({json: {draft: other}}));
    await page.goto('/transcriptions');
    await page.getByRole('tab', {name: /В реальном времени|Вживую/}).click();
    await page.locator('.live-session-history > summary').click();
    const openSession = page.getByRole('button', {name: 'Открыть сессию'});
    await expect(openSession).toHaveCount(2);
    await openSession.first().click();
    const saved = page.getByRole('heading', {name: 'Сохранённая Live-сессия', exact: true});
    await expect(saved).toBeFocused();
    await expect(page.getByText('0:14 · Спикер 1')).toBeVisible();
    await expect(page.getByText('Проверка согласованной сессии.')).toBeVisible();
    await noHorizontalOverflow(page);
    await page.getByRole('button', {name: 'Экспортировать', exact: true}).click();
    const formats = page.getByRole('heading', {name: 'Экспорт Live-текста', exact: true});
    await expect(formats).toBeFocused();
    await expect(page.getByRole('button', {name: /^SRT/})).toBeEnabled();
    await noHorizontalOverflow(page);
    await page.getByRole('button', {name: /^DOCX/}).click();
    await expect(page.getByRole('heading', {name: 'Файл DOCX подготовлен'})).toBeFocused();
    const docxPending = page.waitForEvent('download');
    await page.getByRole('button', {name: 'Скачать файл'}).click();
    const docx = await docxPending;
    expect(docx.suggestedFilename()).toMatch(/\.docx$/);
    expect(readFileSync(await docx.path()).subarray(0, 4).toString('hex')).toBe('504b0304');
    await docx.delete();
    await page.getByRole('button', {name: 'Выбрать другой формат'}).click();
    await expect(formats).toBeFocused();
    await page.getByRole('button', {name: /^SRT/}).click();
    await expect(page.getByRole('heading', {name: 'Файл SRT подготовлен'})).toBeFocused();
    const srtPending = page.waitForEvent('download');
    await page.getByRole('button', {name: 'Скачать файл'}).click();
    const srt = await srtPending;
    const subtitles = readFileSync(await srt.path(), 'utf8');
    expect(subtitles).toContain('00:00:14,000 --> 00:00:17,000');
    expect(subtitles).toContain('Проверка согласованной сессии.');
    expect(subtitles).not.toContain('Другая локальная запись.');
    await srt.delete();
    await page.getByRole('button', {name: 'К тексту', exact: true}).click();
    await expect(saved).toBeFocused();
    const clear = page.getByRole('button', {name: 'Очистить сессию', exact: true});
    await clear.click();
    const clearHeading = page.getByRole('heading', {name: 'Очистить выбранную сессию?', level: 1});
    await expect(clearHeading).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(clear).toBeFocused();
    expect(deleted).toEqual([]);
    await clear.click();
    await clear.click();
    await expect(page.getByRole('alert').filter({hasText: 'Очистка всех копий черновика не подтверждена'})).toBeVisible();
    await page.getByRole('button', {name: 'Назад', exact: true}).click();
    await expect(page.getByText('Проверка согласованной сессии.')).toBeVisible();
    failedClear = false;
    await clear.click();
    await clear.click();
    await expect(clearHeading).toHaveCount(0);
    await expect(openSession).toHaveCount(1);
    expect(deleted).toEqual([sessionId]);
    await openSession.click();
    await expect(page.getByText('Другая локальная запись.')).toBeVisible();
    await page.getByRole('button', {name: 'Экспортировать', exact: true}).click();
    await expect(page.getByRole('button', {name: /^SRT/})).toBeDisabled();
    await expect(page.getByRole('button', {name: /^VTT/})).toBeDisabled();
    await expect(page.getByRole('button', {name: /^DOCX/})).toBeEnabled();
    expect(capabilityRequests).toBe(0);
  });
}

async function fixtureLiveCapabilityCatalog(page: Page) {
  await page.route('**/api/stt/providers?*', route => route.fulfill({json: {providers: [{
    provider: 'elevenlabs', display_name: 'ElevenLabs', byok_enabled: true, modes: [{
      mode: 'realtime', model: 'scribe_v2_realtime', transport: 'websocket', languages: ['ru','en','detect'],
      diarization: false, dictionaries: false, file_constraints: {max_bytes: null, max_duration_seconds: 1800, audio_channels: [1]},
      health: {available: true, consecutive_failures: 0, retry_after_seconds: null},
    }],
  }]}}));
}

test('Live source without audio releases video and returns to settings without a provider request', async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.addInitScript(() => {
    const local = window as Window & { syntheticCapture?: MediaStream; captureOptions?: DisplayMediaStreamOptions };
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {configurable: true, value: async (options: DisplayMediaStreamOptions) => {
      local.captureOptions = options;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 8;
      local.syntheticCapture = canvas.captureStream(1);
      return local.syntheticCapture;
    }});
  });
  await fixtures(page);
  await fixtureLiveCapabilityCatalog(page);
  let capabilityRequests = 0;
  await page.route('**/api/projects/*/realtime/capability', route => {
    capabilityRequests++;
    return route.abort();
  });
  await page.goto('/transcriptions');
  await page.getByRole('tab', {name: /В реальном времени|Вживую/}).click();
  const start = page.getByRole('button', {name: 'Начать расшифровку', exact: true});
  await expect(start).toBeEnabled();
  const capture = page.getByRole('button', {name: 'Захват', exact:true});
  await capture.click();
  const capturePicker = page.getByRole('dialog', {name: 'Захват', exact:true});
  await expect(capturePicker.getByRole('button', {name:'Звук вкладки',pressed:true})).toBeFocused();
  await capturePicker.getByRole('button', {name: 'Звук окна или экрана', exact:true}).click();
  await capturePicker.getByRole('button', {name: 'Готово'}).click();
  await expect(capture).toBeFocused();
  await start.click();
  await expect(page.getByRole('heading', {name: 'Источник недоступен', level: 1})).toBeFocused();
  await expect(page.getByRole('alert').filter({hasText: 'Браузер не передал звук выбранной вкладки'})).toBeVisible();
  expect(await page.evaluate(() => (window as Window & {syntheticCapture?: MediaStream}).syntheticCapture?.getTracks().map(track => track.readyState))).toEqual(['ended']);
  expect(await page.evaluate(() => (window as Window & {captureOptions?: DisplayMediaStreamOptions}).captureOptions?.video)).toEqual({displaySurface:'window'});
  await noHorizontalOverflow(page);
  await page.getByRole('button', {name: 'Выбрать источник', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Расшифровка в реальном времени', level: 1})).toBeFocused();
  await expect(capture).toContainText('Звук окна или экрана');
  await expect(start).toBeEnabled();
  expect(capabilityRequests).toBe(0);
});

for (const viewport of [{width: 390, height: 844}, {width: 768, height: 1024}, {width: 1280, height: 720}]) {
  test(`Active Live workspace continues or releases capture after full-page confirmation ${viewport.width}`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      const local = window as Window & { syntheticCapture?: MediaStream };
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {configurable: true, value: async () => {
        const audio = new AudioContext();
        const output = audio.createMediaStreamDestination();
        const tone = audio.createOscillator();
        tone.connect(output);
        tone.start();
        await audio.resume();
        local.syntheticCapture = output.stream;
        output.stream.getAudioTracks().forEach(track => {
          const stop = track.stop.bind(track);
          track.stop = () => {
            const wasLive = track.readyState === 'live';
            stop();
            if (wasLive) void audio.close();
          };
        });
        return output.stream;
      }});
    });
    await fixtures(page);
    await fixtureLiveCapabilityCatalog(page);
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket('**/*', socket => {
      if (new URL(socket.url()).hostname === 'api.elevenlabs.io') sockets.push(socket);
      else socket.close();
    });
    let capabilityRequests = 0;
    await page.route('**/api/projects/*/realtime/capability', route => {
      capabilityRequests++;
      return route.fulfill({json: {
        model_id: 'scribe_v2_realtime', audio_format: 'pcm_16000', commit_strategy: 'vad', expires_in_seconds: 60,
        websocket_url: 'wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v2_realtime&token=synthetic&audio_format=pcm_16000&commit_strategy=vad',
      }});
    });
    const writes = new Set<string>();
    const deletes: string[] = [];
    await page.route('**/api/projects/*/realtime/drafts/*', route => {
      const sessionId = new URL(route.request().url()).pathname.split('/').at(-1)!;
      if (route.request().method() === 'DELETE') {
        deletes.push(sessionId);
        return route.fulfill({json: {ok: true}});
      }
      if (route.request().method() === 'PUT') {
        writes.add(sessionId);
        return route.fulfill({json: {draft: {...route.request().postDataJSON(), client_session_id: sessionId}}});
      }
      return route.fallback();
    });
    await page.goto('/transcriptions');
    await page.getByRole('tab', {name: /В реальном времени|Вживую/}).click();
    await page.getByRole('button', {name:'Захват',exact:true}).click();
    const capturePicker = page.getByRole('dialog', {name:'Захват',exact:true});
    await capturePicker.getByRole('button', {name:'Микрофон',exact:true}).click();
    await capturePicker.getByRole('button', {name:'Готово'}).click();
    const recognition = page.getByRole('button', {name:'Провайдер и язык',exact:true});
    await recognition.click();
    const recognitionPicker = page.getByRole('dialog', {name:'Распознавание',exact:true});
    await expect(recognitionPicker.getByRole('button', {name:'ElevenLabs · Русский',pressed:true})).toBeFocused();
    await recognitionPicker.getByRole('button', {name:'ElevenLabs · Английский'}).click();
    await recognitionPicker.getByRole('button', {name:'Готово'}).click();
    await expect(recognition).toContainText('ElevenLabs · Английский');
    const start = page.getByRole('button', {name: 'Начать расшифровку', exact: true});
    const stop = page.getByRole('button', {name: 'Остановить', exact: true});
    const liveText = page.getByRole('heading', {name: 'Текст в реальном времени'});
    await start.click();
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0].send(JSON.stringify({message_type: 'session_started'}));
    sockets[0].send(JSON.stringify({
      message_type: 'committed_transcript_with_timestamps', text: 'Первая реплика записи.', start_seconds: 14, end_seconds: 17,
    }));
    sockets[0].send(JSON.stringify({message_type: 'partial_transcript', text: 'Следующая фраза'}));
    await expect(liveText).toBeVisible();
    await expect(page.getByText('Первая реплика записи.')).toBeInViewport();
    await expect(page.getByText('Следующая фраза', {exact: true})).toBeInViewport();
    await expect(stop).toBeInViewport();
    await expect(page.getByRole('button', {name: 'Открыть окно субтитров'})).toBeInViewport();
    await expect.poll(() => writes.size).toBe(1);
    await noHorizontalOverflow(page);
    const clear = page.getByRole('button', {name: 'Очистить', exact: true});
    const clearTitle = page.getByRole('heading', {name: 'Очистить выбранную сессию?', level: 1});
    const keep = page.getByRole('checkbox', {name: 'Оставить захват открытым'});
    const confirm = page.getByRole('button', {name: 'Очистить сессию', exact: true});
    await clear.click();
    await expect(clearTitle).toBeFocused();
    await expect(keep).not.toBeChecked();
    expect(deletes).toEqual([]);
    await noHorizontalOverflow(page);
    await keep.check();
    await confirm.click();
    await expect(stop).toBeFocused();
    await expect(page.getByText('Первая реплика записи.')).toHaveCount(0);
    expect(await page.evaluate(() => (window as Window & {syntheticCapture?: MediaStream}).syntheticCapture?.getAudioTracks()[0].readyState)).toBe('live');
    await expect.poll(() => deletes.length).toBe(1);
    sockets[0].send(JSON.stringify({
      message_type: 'committed_transcript_with_timestamps', text: 'Запись продолжается.', start_seconds: 25, end_seconds: 27,
    }));
    await expect(page.getByText('Запись продолжается.')).toBeVisible();
    await expect.poll(() => writes.size).toBe(2);
    await clear.click();
    await expect(keep).not.toBeChecked();
    await confirm.click();
    await expect(clearTitle).toHaveCount(0);
    await expect(start).toBeFocused();
    expect(await page.evaluate(() => (window as Window & {syntheticCapture?: MediaStream}).syntheticCapture?.getAudioTracks()[0].readyState)).toBe('ended');
    expect(deletes).toEqual([...writes]);
    expect(capabilityRequests).toBe(1);
    expect(sockets).toHaveLength(1);
  });
}

test('Live local recovery migrates legacy text and isolates independently cleared sessions', async ({page}) => {
  await page.goto('/about.html');
  const result = await page.evaluate(async () => {
    const databaseName = 'studio-realtime-recovery';
    const owner = 'synthetic-owner';
    const projectId = 'synthetic-project';
    const legacy = {key: `${owner}:${projectId}`, owner_user_id: owner, project_id: projectId,
      client_session_id: 'legacy_session_123456789', revision: 1, committed_segments: ['legacy retained text'],
      partial: '', updated_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-02T00:00:00Z'};
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('drafts', {keyPath:'key'});
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction('drafts', 'readwrite');
        transaction.objectStore('drafts').put(legacy);
        transaction.oncomplete = () => { database.close(); resolve(); };
        transaction.onerror = () => { database.close(); reject(transaction.error); };
      };
    });
    const modulePath = '/src/realtimeDrafts.ts';
    const drafts = await import(modulePath);
    const recovered = await drafts.loadLocalRealtimeDraft(owner, projectId);
    const first = drafts.makeRealtimeDraft({ownerUserId:owner, projectId,
      clientSessionId:'new_session_123456789a', revision:1, committedSegments:['first tab'], partial:''});
    const second = drafts.makeRealtimeDraft({ownerUserId:owner, projectId,
      clientSessionId:'new_session_123456789b', revision:1, committedSegments:['second tab'], partial:''});
    await Promise.all([drafts.saveLocalRealtimeDraft(first), drafts.saveLocalRealtimeDraft(second)]);
    const before = await drafts.listLocalRealtimeDrafts(owner, projectId);
    await drafts.deleteLocalRealtimeDraft(owner, projectId, first.client_session_id);
    let lateRejected = false;
    try { await drafts.saveLocalRealtimeDraft({...first, revision:999}); }
    catch (error) { lateRejected = error instanceof Error && error.message === 'realtime_draft_cleared'; }
    const after = await drafts.listLocalRealtimeDrafts(owner, projectId);
    const otherOwner = await drafts.listLocalRealtimeDrafts('other-owner', projectId);
    const otherProject = await drafts.listLocalRealtimeDrafts(owner, 'other-project');
    const cleared = await drafts.loadLocalRealtimeDraft(owner, projectId, new Date(), first.client_session_id);
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
    });
    return {legacy: recovered?.committed_segments, before: before.length, after: after.map((row: {client_session_id:string}) => row.client_session_id).sort(),
      lateRejected, cleared, otherOwner:otherOwner.length, otherProject:otherProject.length};
  });
  expect(result).toEqual({legacy:['legacy retained text'], before:3,
    after:['legacy_session_123456789','new_session_123456789b'], lateRejected:true, cleared:null, otherOwner:0, otherProject:0});
});

for (const width of [390, 768]) {
  test(`connection shortcuts focus each visible target at ${width}px`, async ({page}) => {
    await page.setViewportSize({width, height: 844});
    await fixtures(page);
    await page.goto('/settings/connections');
    const jumps = page.getByRole('navigation', {name:'На этой странице'});
    for (const label of ['Провайдеры', 'Облачные диски', 'Компьютер']) {
      await jumps.getByRole('link', {name: label, exact:true}).press('Enter');
      const heading = page.getByRole('heading', {level:2, name:label, exact:true});
      await expect(heading).toBeFocused();
      await expect(heading).toBeInViewport({ratio:1});
      await expect(heading).toHaveCSS('outline-style', 'solid');
    }
    await noHorizontalOverflow(page);
  });
}
