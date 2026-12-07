/** The name of the shortcut modifier on this machine: Cmd on Apple keyboards, Ctrl elsewhere. */
export const modKeyLabel = (platform: string = navigator.platform): string =>
  /Mac|iPhone|iPad|iPod/i.test(platform) ? '⌘' : 'Ctrl';
