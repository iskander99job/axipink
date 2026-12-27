import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';

export default defineConfig(({ command, isPreview }) => {
  const repository = process.env.GITHUB_REPOSITORY?.split('/')[1];

  let commit = process.env.GITHUB_SHA ?? 'unknown';
  if (!process.env.GITHUB_SHA) {
    try {
      commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { /* Source archives may have no Git metadata. */ }
  }

  return {
    define: { 'import.meta.env.VITE_BUILD_COMMIT': JSON.stringify(commit) },
    base: repository && (command === 'build' || isPreview) ? `/${repository}/` : '/',
  };
});
