import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ command, isPreview, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'CLIENT_');
  const repository = process.env.GITHUB_REPOSITORY?.split('/')[1];

  return {
    envPrefix: [],
    define: {
      'import.meta.env.CLIENT_API_URL': JSON.stringify(env.CLIENT_API_URL ?? ''),
      'import.meta.env.CLIENT_GAME_SERVER_URL': JSON.stringify(env.CLIENT_GAME_SERVER_URL ?? ''),
    },
    base: repository && (command === 'build' || isPreview) ? `/${repository}/` : '/',
  };
});
