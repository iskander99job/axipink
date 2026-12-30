import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';

const root = new URL('../client/assets/weapons/', import.meta.url);
const output = new URL('../client/generated/', import.meta.url);
const families = ['bazooka', 'grenade', 'teleport_grenade', 'shotgun', 'uzi'];
const positive = ['chargeSeconds', 'projectileRadius', 'projectileWidth', 'heldWidth', 'throwReferenceWidth', 'lifetime', 'fuseSeconds', 'stopSpeed', 'stopSeconds', 'range', 'traceCount', 'shotsPerTurn', 'burstDuration', 'minAimRecoilDegrees', 'maxAimRecoilDegrees', 'visualRecoilSeconds'];
const nonnegative = ['maxDamage', 'damageRadius', 'cutRadius', 'forceRadius', 'impulseSpeed', 'minSpeed', 'maxSpeed', 'gravityScale',
  'restitution', 'friction', 'angularDamping', 'warningSeconds', 'horizontalKnockback', 'liftSpeed', 'airLiftLimit', 'visualRecoilDistance', 'spreadDegrees', 'damage', 'speed', 'radius'];
const battleProps = ['maxDamage', 'damageRadius', 'cutRadius', 'forceRadius', 'impulseSpeed', 'minSpeed', 'maxSpeed',
  'gravityScale', 'restitution', 'chargeSeconds', 'projectileRadius', 'projectileWidth', 'projectilePivotX',
  'projectilePivotY', 'minAimAngle', 'maxAimAngle'];
const motionKeys = ['equipDurationMs', 'unequipDurationMs', 'lowerDistance', 'lowerAngleDeg', 'recoilDistance', 'recoilAngleDeg',
  'recoilDurationMs', 'recoveryDurationMs', 'bodyRecoilDeg'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.trim().length > 0;
const point = value => record(value) && Number.isFinite(value.x) && Number.isFinite(value.y);

async function json(dir, file, fail) {
  try {
    return JSON.parse(await readFile(new URL(file, dir), 'utf8'));
  } catch (error) {
    fail(file, error.message);
  }
}

function validate(config, id, level, fail) {
  const check = (condition, field) => { if (!condition) fail('weapon.config.json', `Некорректный параметр ${field}`); };
  check(record(config), 'JSON');
  check(config.weaponId === id, 'weaponId');
  check(config.level === level, 'level');
  check(label(config.displayName), 'displayName');
  check(record(config.props), 'props');
  check(config.arsenalUi === undefined || Number.isFinite(config.arsenalUi?.y), 'arsenalUi.y');
  for (const [key, prop] of Object.entries(config.props)) {
    check(record(prop) && label(prop.name) && (prop.hiddenInShop === undefined || typeof prop.hiddenInShop === 'boolean'), `props.${key}`);
    const value = prop.value;
    const valid = ['affectedByWind', 'hitsFighters'].includes(key) ? typeof value === 'boolean' && prop.hiddenInShop === true
      : Number.isFinite(value) && (!positive.includes(key) || value > 0) && (!nonnegative.includes(key) || value >= 0);
    check(valid, `props.${key}.value`);
  }

  const rolling = id === 'grenade' || id === 'teleport_grenade';
  const combat = rolling || id === 'bazooka';
  const required = combat ? [...battleProps] : id === 'shotgun'
    ? ['maxDamage', 'shotsPerTurn', 'range', 'traceCount', 'spreadDegrees', 'cutRadius', 'damageRadius', 'forceRadius', 'impulseSpeed']
    : ['maxDamage', 'shotsPerTurn', 'range', 'burstDuration', 'minAimRecoilDegrees', 'maxAimRecoilDegrees', 'cutRadius', 'horizontalKnockback', 'liftSpeed', 'airLiftLimit', 'visualRecoilDistance', 'visualRecoilSeconds'];
  if (id === 'bazooka') required.push('lifetime');
  if (rolling) required.push('heldWidth', 'throwReferenceWidth', 'spinSpeed', 'friction', 'angularDamping');
  if (id === 'grenade') required.push('fuseSeconds', 'warningSeconds');
  if (id === 'teleport_grenade') required.push('stopSpeed', 'stopSeconds', 'affectedByWind', 'hitsFighters');
  for (const key of required) check(Object.hasOwn(config.props, key), `props.${key}`);
  check(['left', 'right'].includes(config.nativeFacing), 'nativeFacing');
  for (const key of ['offset', 'grip_near']) check(point(config[key]), key);
  if (combat) {
    check(['muzzle', 'character'].includes(config.aimIndicator?.mode) && Number.isFinite(config.aimIndicator.offset), 'aimIndicator');
    check(config.props.minSpeed.value <= config.props.maxSpeed.value, 'props.minSpeed / maxSpeed');
    check(config.props.minAimAngle.value <= config.props.maxAimAngle.value, 'props.minAimAngle / maxAimAngle');
  }
  if (rolling || id === 'uzi') {
    check(config.visualHold === 'one-handed', 'visualHold');
    check(['arm_near', 'arm_far'].includes(config.arm), 'arm');
    check(config.renderOrder === `before:${config.arm}`, 'renderOrder');
    check(point(config.armPoseOffset) && Number.isFinite(config.armPoseOffset.angle), 'armPoseOffset');
    check(Number.isFinite(config.nearArmMotionWeight) && config.nearArmMotionWeight >= 0 && config.nearArmMotionWeight <= 1, 'nearArmMotionWeight');
    check(Array.isArray(config.assetViewBox) && config.assetViewBox.length === 4 &&
      config.assetViewBox.every(Number.isFinite) && config.assetViewBox[2] > 0 && config.assetViewBox[3] > 0, 'assetViewBox');
  }
  if (!rolling) check(Number.isFinite(config.scale) && config.scale > 0, 'scale');
  if (id === 'uzi') {
    check(Number.isSafeInteger(config.props.shotsPerTurn.value) && config.props.shotsPerTurn.value >= 2, 'props.shotsPerTurn.value');
    check(config.props.minAimRecoilDegrees.value <= config.props.maxAimRecoilDegrees.value,
      'props.minAimRecoilDegrees / maxAimRecoilDegrees');
    check(point(config.muzzle), 'muzzle');
    check(config.arm === 'arm_near', 'arm');
    check(config.aimIndicator?.mode === 'muzzle' && Number.isFinite(config.aimIndicator.offset), 'aimIndicator');
    check(Number.isFinite(config.minAimAngle) && Number.isFinite(config.maxAimAngle) &&
      config.minAimAngle <= config.maxAimAngle, 'minAimAngle / maxAimAngle');
  }
  if (id === 'shotgun') {
    check(Number.isFinite(config.shotOriginScale) && config.shotOriginScale > 0, 'shotOriginScale');
    check(Number.isSafeInteger(config.props.shotsPerTurn.value), 'props.shotsPerTurn.value');
    check(Number.isInteger(config.props.traceCount.value) && config.props.traceCount.value <= 16, 'props.traceCount.value');
    check(config.props.spreadDegrees.value < 180, 'props.spreadDegrees.value');
    check(config.renderOrder === 'before:arm_far', 'renderOrder');
    check(Number.isFinite(config.minAimAngle) && Number.isFinite(config.maxAimAngle) &&
      config.minAimAngle <= config.maxAimAngle, 'minAimAngle / maxAimAngle');
  }
  if (id === 'bazooka' || id === 'shotgun') {
    for (const key of ['pivot', 'grip_far', 'muzzle']) check(point(config[key]), key);
  }
}

export async function discoverWeaponLevels() {
  const levels = [];
  for (const id of families) {
    const dir = new URL(`${id}/`, root);
    const entries = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && /^level\d+$/.test(entry.name))
      .map(entry => ({ name: entry.name, level: Number(entry.name.slice(5)) }))
      .sort((a, b) => a.level - b.level);
    if (!entries.some(({ name }) => name === 'level1')) throw Error(`${id}/level1/weapon.config.json: отсутствует базовый уровень`);
    const seen = new Set();
    let defaultMotion;
    for (const { name, level } of entries) {
      const prefix = `${id}/${name}`;
      const fail = (file, message) => { throw Error(`${prefix}/${file}: ${message}`); };
      if (seen.has(level)) fail('weapon.config.json', `Повторный уровень ${level}`);
      if (!Number.isInteger(level) || level < 1 || level > 2_147_483_647 || name !== `level${level}`) {
        fail('weapon.config.json', 'Ожидается имя папки levelN с положительным целым номером');
      }
      seen.add(level);
      const levelDir = new URL(`${name}/`, dir);
      const config = await json(levelDir, 'weapon.config.json', fail);
      validate(config, id, level, fail);
      const files = await readdir(levelDir, { withFileTypes: true });
      const svg = files.filter(file => file.isFile() && file.name.endsWith('.svg')).map(file => file.name).sort();
      const required = ['weapon.svg', 'icon.webp'];
      if (id === 'bazooka') required.push('rocket.svg');
      for (const file of required) {
        const asset = await stat(new URL(file, levelDir)).catch(() => undefined);
        if (!asset?.isFile() || !asset.size) fail(file, 'Отсутствует обязательный ресурс или файл пуст');
      }
      let motion;
      if (id === 'bazooka' || id === 'shotgun') {
        const file = 'weapon-motion.config.json';
        if (level === 1 || files.some(entry => entry.name === file)) {
          motion = await json(levelDir, file, fail);
          for (const key of motionKeys) {
            if (!Number.isFinite(motion?.[key]) || (key.endsWith('Ms') && motion[key] <= 0)) fail(file, `Некорректный параметр ${key}`);
          }
          if (level === 1) defaultMotion = motion;
        } else motion = defaultMotion;
      }
      levels.push({ id, level, prefix, levelDir, config, svg, motion });
    }
  }
  return levels;
}

export async function generateWeaponRegistry(levels) {
  levels ??= await discoverWeaponLevels();
  await mkdir(output, { recursive: true });
  const groups = families.map(id => {
    const entries = levels.filter(entry => entry.id === id).map(({ level, motion }) =>
      `    { config: ${id}_${level}${motion ? `, motion: ${JSON.stringify(motion)}` : ''} },`);
    return `  ${id}: [\n${entries.join('\n')}\n  ],`;
  });
  const imports = levels.map(({ id, level, prefix }) =>
    `import ${id}_${level} from '../assets/weapons/${prefix}/weapon.config.json';`);
  const source = `// Generated by scripts/weapon-levels.mjs.\n${imports.join('\n')}\n\nexport const weaponLevels = {\n${groups.join('\n')}\n};\n`;
  const target = new URL('weapon-levels.ts', output);
  if (await readFile(target, 'utf8').catch(() => '') !== source) {
    const temporary = new URL(`weapon-levels.${process.pid}.tmp`, output);
    await writeFile(temporary, source);
    await rename(temporary, target);
  }
}
