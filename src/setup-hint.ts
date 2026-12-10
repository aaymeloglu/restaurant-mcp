import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Text appended to "not configured" errors. An agent reads these, so they say
 * where credentials are entered and that chat is not the place.
 */
export function setupHint(target: 'resy' | 'opentable'): string {
  return (
    `Ask the user to run \`npm run setup -- ${target}\` in ${REPO_DIR} from their own terminal. ` +
    'Credentials are entered there. Do not ask for them or accept them in chat.'
  );
}
