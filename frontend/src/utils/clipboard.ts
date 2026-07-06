/**
 * Copy text to the clipboard, with a fallback for non-secure contexts.
 *
 * The IDE is often served over plain HTTP on a LAN/remote IP (not localhost,
 * not HTTPS). In that case `navigator.clipboard` is undefined, so we fall back
 * to a hidden <textarea> + document.execCommand('copy'), which still works.
 *
 * Returns true if the copy succeeded.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  // Preferred path — only available in secure contexts (HTTPS / localhost).
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to execCommand fallback
    }
  }

  // Fallback for non-secure contexts.
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
