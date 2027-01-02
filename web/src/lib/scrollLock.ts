let locks = 0;
let previousOverflow = '';
let previousPaddingRight = '';

export function lockScroll(): void {
  if (typeof document === 'undefined') return;
  if (locks === 0) {
    previousOverflow = document.body.style.overflow;
    previousPaddingRight = document.body.style.paddingRight;
    const scrollbar = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = 'hidden';
    if (scrollbar > 0) document.body.style.paddingRight = `${scrollbar}px`;
  }
  locks++;
}

export function unlockScroll(): void {
  if (typeof document === 'undefined' || locks <= 0) return;
  locks--;
  if (locks === 0) {
    document.body.style.overflow = previousOverflow;
    document.body.style.paddingRight = previousPaddingRight;
  }
}
