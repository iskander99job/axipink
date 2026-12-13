import { defineConfig } from 'vite';

export default defineConfig(({ command, isPreview }) => {
  const repository = process.env.GITHUB_REPOSITORY?.split('/')[1];

  return {
    base: repository && (command === 'build' || isPreview) ? `/${repository}/` : '/',
  };
});
