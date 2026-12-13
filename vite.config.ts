import { defineConfig } from 'vite';

export default defineConfig(({ command, isPreview }) => {
  const repository = process.env.GITHUB_REPOSITORY?.split('/')[1];

  return {
    base: repository && (command === 'build' || isPreview) ? `/${repository}/` : '/',
    define: {
      'import.meta.env.VITE_CLIENT_BUILD': JSON.stringify(process.env.GITHUB_SHA?.slice(0, 12) ??
        `local-${process.env.npm_package_version ?? 'dev'}`),
    },
  };
});
