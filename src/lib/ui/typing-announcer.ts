/**
 * Announces the result of typing once the typing pauses (Issue #2257).
 *
 * Every key press makes a screen reader drop what it is saying and what it has
 * queued. A message that appears on one key is therefore lost on somebody who
 * goes on typing, and it does not appear again. Here each key takes the message
 * back, and the pause after the last one brings it.
 *
 * `region` is an element with a live role that stays in the page. Only its text
 * changes.
 */
const TYPING_PAUSE_MS = 1000;

export function typingAnnouncer(
  region: HTMLElement | null
): (message: string | null) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;

  return (message) => {
    clearTimeout(timer);

    if (region === null) {
      return;
    }

    region.textContent = "";

    if (message !== null) {
      timer = setTimeout(() => {
        region.textContent = message;
      }, TYPING_PAUSE_MS);
    }
  };
}
