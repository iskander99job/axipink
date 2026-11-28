import { OrientationManager } from './platform/orientation-manager';
import './style.css';
import './main-menu.css';

const shell = document.querySelector<HTMLElement>('#game-shell')!;
const viewport = document.querySelector<HTMLElement>('#viewport')!;
const overlay = document.querySelector<HTMLElement>('#ui-overlay')!;
const menu = document.querySelector<HTMLElement>('#main-menu')!;
let activeScreen = menu.querySelector<HTMLElement>('#menu-home')!;

for (const button of menu.querySelectorAll<HTMLButtonElement>('[data-screen]')) {
  const nextScreen = menu.querySelector<HTMLElement>(`#menu-${button.dataset.screen}`)!;
  button.addEventListener('click', () => {
    activeScreen.hidden = true;
    nextScreen.hidden = false;
    activeScreen = nextScreen;
    activeScreen.querySelector('h1')?.focus({ preventScroll: true });
  });
}

const orientation = new OrientationManager(shell, viewport, overlay, null, () => {});
orientation.bridge.ready();
