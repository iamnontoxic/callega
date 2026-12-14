import type { PlatformId } from '../api/types';

export const ALLOWED_MEETING_HOSTS = [
  'meet.google.com',
  'telemost.yandex.ru',
  'telemost.360.yandex.ru',
] as const;

export interface UrlValidationResult {
  valid: boolean;
  normalizedUrl?: string;
  host?: string;
  platform?: PlatformId;
  platformLabel?: string;
  error?: string;
}

/**
 * Строгая валидация URL встречи (1-в-1 с `callega_protocol::meeting::validate_meeting_url`).
 * Блокирует любые неразрешённые домены, пустые пути и подмены поддоменов.
 */
export function validateMeetingUrl(rawInput: string): UrlValidationResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: 'Вставьте ссылку на встречу Google Meet или Яндекс Телемост.',
    };
  }

  if (/\s/.test(trimmed)) {
    return {
      valid: false,
      error: 'Ссылка не должна содержать пробелы.',
    };
  }

  // Схема: строго `https://` — как в `normalize_meeting_url` демона.
  // `http://` и любые другие схемы отклоняются локально, до POST.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (schemeMatch && schemeMatch[1].toLowerCase() !== 'https') {
    return {
      valid: false,
      error:
        schemeMatch[1].toLowerCase() === 'http'
          ? 'Ссылка должна использовать https:// — http:// запрещён.'
          : 'Поддерживаются только ссылки https://.',
    };
  }
  const candidate = schemeMatch ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      valid: false,
      error: 'Некорректный формат URL. Пример: https://meet.google.com/abc-defg-hij',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Поддерживаются только ссылки https://.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_MEETING_HOSTS.includes(host as (typeof ALLOWED_MEETING_HOSTS)[number])) {
    return {
      valid: false,
      host,
      error: 'Нужна ссылка Google Meet или Яндекс Телемоста.',
    };
  }

  // Userinfo (`user:pass@host` и даже пустой `@host`) запрещён — 1-в-1 с демоном.
  const authorityRaw = candidate.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').split(/[/?#]/)[0] ?? '';
  if (authorityRaw.includes('@') || parsed.username !== '' || parsed.password !== '') {
    return {
      valid: false,
      host,
      error: 'Некорректная ссылка — уберите логин и символ @ из адреса.',
    };
  }

  // Query и fragment отбрасываются при нормализации (как в демоне).
  const pathClean = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (!pathClean) {
    return {
      valid: false,
      host,
      error: 'Укажите полную ссылку с идентификатором комнаты.',
    };
  }

  if (host === 'meet.google.com') {
    // Непустой код комнаты (abc-defg-hij, lookup/...); демон дополняет только
    // непустоту пути и приводит его к нижнему регистру.
    return {
      valid: true,
      normalizedUrl: `https://${host}/${pathClean.toLowerCase()}`,
      host,
      platform: 'google_meet',
      platformLabel: 'Google Meet',
    };
  }

  // Yandex Telemost: путь строго /j/<id> (регистр J не важен, id непустой).
  if (!/^j\//i.test(pathClean) || pathClean.length <= 2) {
    return {
      valid: false,
      host,
      error: 'Укажите ссылку комнаты Телемоста (например, telemost.yandex.ru/j/1234567890).',
    };
  }

  return {
    valid: true,
    normalizedUrl: `https://${host}/j/${pathClean.slice(2)}`,
    host,
    platform: 'yandex_telemost',
    platformLabel: 'Яндекс Телемост',
  };
}

export function platformDisplayName(platform: PlatformId): string {
  switch (platform) {
    case 'google_meet':
      return 'Google Meet';
    case 'yandex_telemost':
      return 'Яндекс Телемост';
    case 'zoom_web':
      return 'Zoom';
    case 'teams_web':
      return 'Teams';
    case 'jitsi':
      return 'Jitsi';
  }
}
