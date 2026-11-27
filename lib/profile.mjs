import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, readJson } from './session.mjs';

const relay = fileURLToPath(new URL('../projects/relay.json', import.meta.url));
const fields = ['image', 'model', 'workdir', 'taskPath', 'sharedPath', 'sharedDirectory', 'requiredFiles',
  'credentials', 'tools', 'skills', 'systemPrompt', 'appendSystemPrompt', 'smoke'];
const disabled = ['--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve'];
const reserved = ['/work/sessions', '/work/checkpoint.jsonl'];
const validText = value => typeof value === 'string' && !!value.trim() && !value.includes('\0');
const workPath = value => validText(value) && value.startsWith('/work/') && !value.includes(':')
  && path.posix.normalize(value) === value && !value.endsWith('/');
const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function validate(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || Object.keys(config).some(key => !fields.includes(key))) throw new Error('Invalid project configuration fields.');
  for (const field of ['image', 'model', 'systemPrompt']) {
    if (!validText(config[field])) throw new Error(`Project requires a nonempty ${field}.`);
  }
  if (!/^[a-z][a-z0-9-]*\/[a-z0-9][^\s]*$/iu.test(config.model) || config.image.startsWith('-')) {
    throw new Error('Project requires an image reference and a provider/model.');
  }
  if (!workPath(config.workdir) || !workPath(config.taskPath)
    || (config.sharedPath !== undefined && !workPath(config.sharedPath))) {
    throw new Error('Project workdir and mount paths must be normalized paths below /work.');
  }
  if (config.sharedDirectory !== undefined && (!validText(config.sharedDirectory) || !config.sharedPath)) {
    throw new Error('Project sharedDirectory requires a sharedPath.');
  }
  if (config.appendSystemPrompt !== undefined && !validText(config.appendSystemPrompt)) {
    throw new Error('Project appendSystemPrompt must be nonempty text.');
  }
  if (config.smoke !== undefined && (!Array.isArray(config.smoke) || !config.smoke.length
    || !config.smoke.every(validText) || config.smoke[0].startsWith('-'))) {
    throw new Error('Project smoke must be a command and optional arguments.');
  }
  const locations = [...reserved, config.taskPath];
  if (config.sharedPath) locations.push(config.sharedPath);
  if (reserved.some(location => overlaps(config.workdir, location))
    || locations.some((location, index) => locations.slice(index + 1).some(other => overlaps(location, other)))) {
    throw new Error('Project mount paths must not overlap.');
  }
  const arrays = {
    tools: value => typeof value === 'string' && /^(read|bash|edit|write|grep|find|ls)$/.test(value),
    skills: value => workPath(value) && !locations.some(location => overlaps(value, location)),
    requiredFiles: value => validText(value) && value !== '.' && value !== '..' && path.basename(value) === value,
    credentials: value => typeof value === 'string' && /^[A-Z][A-Z0-9_]*_API_KEY$/.test(value),
  };
  for (const [key, valid] of Object.entries(arrays)) {
    const items = config[key] ?? [];
    if (!Array.isArray(items) || !items.every(valid) || new Set(items).size !== items.length) {
      throw new Error(`Invalid project ${key}.`);
    }
    config[key] = items;
  }
}

export async function loadProject(explicit, { useBundled = false, legacy = useBundled, data } = {}) {
  const candidates = useBundled ? [relay] : explicit !== undefined ? [path.resolve(explicit)]
    : [path.resolve('practicum.json'), path.resolve('agent-lab.json'), relay];
  let filename, config;
  for (const file of candidates) {
    try {
      config = data ?? await readJson(file);
      filename = file;
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || file === candidates.at(-1)) throw error;
    }
  }
  legacy ||= explicit === undefined && filename === relay;
  validate(config);
  const flags = [...disabled, ...config.skills.flatMap(skill => ['--skill', skill])];
  if (config.tools.length) flags.push('--tools', config.tools.join(','));
  else flags.push('--no-tools');
  flags.push('--system-prompt', config.systemPrompt);
  if (config.appendSystemPrompt) flags.push('--append-system-prompt', config.appendSystemPrompt);
  const { workdir, taskPath, sharedPath, requiredFiles, credentials, model } = config;
  const profile = digest(JSON.stringify(legacy ? flags : { workdir, taskPath, sharedPath, requiredFiles, credentials, model, flags }));
  const shared = config.sharedDirectory && path.resolve(path.dirname(filename), config.sharedDirectory);
  const { sharedDirectory, smoke, ...portable } = config;
  return { ...config, flags, profile, legacy, shared, filename, portable };
}
