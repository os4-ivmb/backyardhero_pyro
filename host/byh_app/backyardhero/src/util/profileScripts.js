import fs from 'fs';
import path from 'path';

// Locate the bundled fp_gen tools on desktop, Docker and local dev hosts.
export function findProfileScript(name) {
  const script = path.join('fp_gen', name);
  const cwd = process.cwd();
  return [
    ...(process.env.BYH_PYTHINGS_DIR ? [path.resolve(process.env.BYH_PYTHINGS_DIR, script)] : []),
    path.join('/app/pythings', script),
    path.resolve(cwd, '../../pythings', script),
    path.resolve(cwd, '../../../pythings', script),
    path.resolve(cwd, '../../../../pythings', script),
  ].find(p => fs.existsSync(p));
}

export function findPython(scriptPath) {
  if (process.env.PYTHON_PATH) return process.env.PYTHON_PATH;
  const venv = path.join(path.dirname(scriptPath), 'venv');
  const python = process.platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');
  return fs.existsSync(python) ? python : 'python3';
}
