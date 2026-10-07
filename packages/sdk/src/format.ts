// Escaping rules from https://core.telegram.org/bots/api#formatting-options.
// Each helper is a single pass over the input, so no replacement can re-escape another one's output.

const HTML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/** Escapes text for parse_mode "HTML" (`&`, `<`, `>`, plus `"` so the result is also safe inside an href). */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => HTML_ENTITIES[char] ?? char);
}

/** Escapes text for parse_mode "MarkdownV2" outside of code entities and link URLs. */
export function escapeMarkdownV2(text: string): string {
  return text.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&");
}

/** Escapes text placed inside a MarkdownV2 `pre`/`code` entity, where only "`" and "\" are escaped. */
export function escapeMarkdownV2Code(text: string): string {
  return text.replace(/[`\\]/g, "\\$&");
}

/** Escapes text placed inside the (...) part of a MarkdownV2 inline link, where only ")" and "\" are escaped. */
export function escapeMarkdownV2Url(url: string): string {
  return url.replace(/[)\\]/g, "\\$&");
}
