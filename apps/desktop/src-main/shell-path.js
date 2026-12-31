// Apps started from the Dock or Finder get a minimal PATH, but `t3` lives in the user's shell PATH
// (Homebrew, npm, nvm, ...). Ask the login shell once.
const childProcess = require('child_process');
const os = require('os');
const path = require('path');

let promise = null;

/** @returns {Promise<string>} */
const getShellPath = () => {
  if (!promise) {
    promise = new Promise((resolve) => {
      if (process.platform === 'win32') {
        const npmDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : null;
        resolve([process.env.PATH || process.env.Path, npmDir].filter(Boolean).join(path.delimiter));
        return;
      }
      const fallback = [
        process.env.PATH,
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(os.homedir(), '.local', 'bin')
      ].filter(Boolean).join(path.delimiter);
      const shell = process.env.SHELL || '/bin/sh';
      childProcess.execFile(shell, ['-ilc', 'printf "__AW_PATH__%s__AW_PATH__" "$PATH"'], {
        timeout: 8000,
        encoding: 'utf8'
      }, (error, stdout) => {
        const match = typeof stdout === 'string' && stdout.match(/__AW_PATH__(.*)__AW_PATH__/);
        resolve(match && match[1] ? `${match[1]}${path.delimiter}${fallback}` : fallback);
      });
    });
  }
  return promise;
};

module.exports = getShellPath;
