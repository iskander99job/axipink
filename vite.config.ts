import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'CLIENT_');

  return {
    envPrefix: [],
    define: {
      'import.meta.env.CLIENT_API_URL': JSON.stringify(env.CLIENT_API_URL ?? ''),
      'import.meta.env.CLIENT_GAME_SERVER_URL': JSON.stringify(env.CLIENT_GAME_SERVER_URL ?? ''),
    },
  };
});
