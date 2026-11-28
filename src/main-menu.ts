import type { BotDifficulty } from './battle/bot-config';
import { OrientationManager } from './platform/orientation-manager';
import './style.css';
import './main-menu.css';

const shell = document.querySelector<HTMLElement>('#game-shell')!;
const viewport = document.querySelector<HTMLElement>('#viewport')!;
const overlay = document.querySelector<HTMLElement>('#ui-overlay')!;
const menu = document.querySelector<HTMLElement>('#main-menu')!;
const home = menu.querySelector<HTMLElement>('#menu-home')!;
let activeScreen = home;

function showScreen(screen: HTMLElement) {
  activeScreen.hidden = true;
  screen.hidden = false;
  activeScreen = screen;
  screen.querySelector('h1')?.focus({ preventScroll: true });
}

for (const button of menu.querySelectorAll<HTMLButtonElement>('[data-screen]')) {
  const nextScreen = menu.querySelector<HTMLElement>(`#menu-${button.dataset.screen}`)!;
  button.addEventListener('click', () => showScreen(nextScreen));
}

const orientation = new OrientationManager(shell, viewport, overlay, null, () => {});
orientation.bridge.ready();

const missions = menu.querySelectorAll<HTMLButtonElement>('[data-difficulty]');
const back = menu.querySelector<HTMLButtonElement>('#menu-missions .menu-back')!;
const status = document.querySelector<HTMLElement>('#mission-status')!;

async function playMission(difficulty: BotDifficulty) {
  back.disabled = true;
  for (const button of missions) button.disabled = true;
  status.hidden = false;
  status.textContent = 'Загрузка боя…';
  try {
    const { startMission } = await import('./main');
    await startMission(orientation, difficulty, () => {
      shell.classList.add('menu-open');
      menu.hidden = false;
      showScreen(home);
    });
    shell.classList.remove('menu-open');
    menu.hidden = true;
    status.hidden = true;
  } catch (error) {
    status.textContent = 'Не удалось запустить бой. Попробуйте ещё раз.';
    console.error(error);
  } finally {
    back.disabled = false;
    for (const button of missions) button.disabled = false;
  }
}
for (const button of missions) {
  const difficulty = button.dataset.difficulty as BotDifficulty;
  button.addEventListener('click', () => void playMission(difficulty));
}
