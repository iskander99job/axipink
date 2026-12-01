import { defineConfig } from 'vite';

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/wormix-client-v2/' : '/',
  build: {
    rolldownOptions: {
      input: ['index.html', 'players/index.html', 'arsenal/index.html'],
    },
  },
}));
