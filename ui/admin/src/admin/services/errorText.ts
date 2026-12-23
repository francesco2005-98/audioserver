import i18n from '../i18n';
import germanMessages from '../i18n/serviceErrors.de.json';

/**
 * A service's fallback error in the language of the page.
 *
 * The English sentence is the key: the services name what they were doing right at the call, and
 * these are only seen when the server gave no sentence of its own.
 */
export function serviceErrorText(message: string): string {
  if (!i18n.language?.startsWith('de')) return message;
  return (germanMessages as Record<string, string>)[message] ?? message;
}

/**
 * The sentence to show for a failed request.
 *
 * The API answers failures as `{ error: "some-code", message: "..." }`, where only `message` is
 * written for a person to read. Without one, the code follows our own sentence: it is what makes
 * two failures of the same call distinguishable, but alone — or in its JSON braces — it says
 * nothing. A body that is not that shape is shown as it is.
 */
export function errorTextFromBody(body: string, fallback: string): string {
  const text = body.trim();
  if (!text) return fallback;
  if (!text.startsWith('{')) return body;
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.trim()) return serviceErrorText(parsed.message);
    return typeof parsed.error === 'string' && parsed.error.trim()
      ? `${fallback} (${parsed.error.trim()})`
      : fallback;
  } catch {
    return body;
  }
}
