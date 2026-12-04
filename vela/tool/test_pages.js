// Execute the actual .ux page scripts with deterministic system API/timer mocks.
'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { execFileSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const { CONSTS } = require('../band/src/common/sm2.js')
const release = process.argv.includes('--release')
assert(process.argv.slice(2).every(arg => arg === '--release'), 'Usage: node tool/test_pages.js [--release]')
const bundles = new Map()

function credential(bytes = 144) {
  return {
    t: 'offline.cred', privateKey: '1'.padStart(64, '0'),
    pubX: CONSTS.GX, pubY: CONSTS.GY, authorInfo: 'AB'.repeat(bytes),
    checksum: 90, expiresAt: 2000000000.125
  }
}

function makeClock() {
  let now = 0
  let nextId = 0
  const tasks = new Map()
  const add = (fn, delay, interval = 0) => {
    const id = ++nextId
    tasks.set(id, { at: now + delay, fn, interval })
    return id
  }
  return {
    setTimeout: (fn, delay = 0) => add(fn, delay),
    setInterval: (fn, delay) => add(fn, delay, delay),
    clear: id => tasks.delete(id),
    advance(ms) {
      const until = now + ms
      let steps = 0
      while (true) {
        const next = [...tasks.entries()].filter(([, task]) => task.at <= until)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
        if (!next) break
        assert(++steps < 10000, 'runaway timer or brightness retry loop')
        const [id, task] = next
        tasks.delete(id)
        now = task.at
        if (task.interval) tasks.set(id, { ...task, at: now + task.interval })
        task.fn()
      }
      now = until
    }
  }
}

function fixture(project, options = {}) {
  const clock = makeClock()
  const values = new Map(Object.entries(options.cache || {}))
  const storageWrites = []
  const storageDeletes = []
  const calls = []
  const state = { mode: options.mode === undefined ? 1 : options.mode, value: 73 }
  const delays = Object.assign({ getMode: 0, getValue: 0, setMode: 0, setValue: 0 }, options.delays)
  const failures = Object.assign({}, options.failures)
  let active = 0
  let maxActive = 0
  const brightness = {}
  for (const method of ['getMode', 'getValue', 'setMode', 'setValue']) {
    brightness[method] = args => {
      calls.push({ method, mode: args.mode, value: args.value })
      active++
      maxActive = Math.max(maxActive, active)
      clock.setTimeout(() => {
        active--
        if (failures[method]) {
          failures[method]--
          if (args.fail) args.fail({}, 1)
          return
        }
        if (method === 'setMode') state.mode = args.mode
        if (method === 'setValue') state.value = args.value
        const result = method === 'getMode' ? { mode: state.mode } : { value: state.value }
        if (args.success) args.success(result)
      }, delays[method])
    }
  }
  const system = {
    '@system.brightness': brightness,
    '@system.storage': {
      get(args) {
        const value = values.get(args.key)
        clock.setTimeout(() => value === undefined ? args.fail && args.fail() : args.success(value), options.storageDelay || 0)
      },
      set(args) { values.set(args.key, args.value); storageWrites.push(args.key) },
      delete(args) { values.delete(args.key); storageDeletes.push(args.key) }
    },
    '@system.interconnect': {}, '@system.file': {}, '@system.router': {}
  }
  const filename = path.join(root, project, 'src/pages/index/index.ux')
  let source = fs.readFileSync(filename, 'utf8')
  let script
  if (release) {
    if (!bundles.has(project)) {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, project, 'src/manifest.json'), 'utf8'))
      const rpk = path.join(root, project, 'dist', manifest.package + '.release.' + manifest.versionName + '.rpk')
      bundles.set(project, execFileSync('python3', ['-c',
        'import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read("pages/index/index.js"))', rpk
      ], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 5 }))
    }
    source = bundles.get(project)
    script = source.replace('export default function', 'module.exports = function')
  } else {
    script = source.match(/<script>([\s\S]*?)<\/script>/)[1]
    script = script.replace(/^import (\w+) from '([^']+)'/gm, (_, name, specifier) => 'const ' + name + ' = __system[' + JSON.stringify(specifier) + ']')
    script = script.replace('export default {', 'module.exports = {')
  }
  const module = { exports: {} }
  const systemRequire = specifier => {
    const key = specifier.replace('@app-module/system.', '@system.')
    assert(Object.hasOwn(system, key), 'unexpected system import: ' + specifier)
    return system[key]
  }
  vm.runInNewContext(script, {
    __system: system, module, require: createRequire(filename),
    $app_require$: systemRequire,
    setTimeout: clock.setTimeout, clearTimeout: clock.clear,
    setInterval: clock.setInterval, clearInterval: clock.clear
  }, { filename })
  let page = module.exports
  if (release) {
    const holder = {}
    page({ setTimeout: clock.setTimeout, setInterval: clock.setInterval,
      clearTimeout: clock.clear, clearInterval: clock.clear, $app_require$: systemRequire }, {}, {}, holder, {})
    const exports = {}
    holder.entry(exports)
    page = exports.default
  }
  Object.assign(page, page.private, page.data)
  page.createConn = () => {}
  page.checkState = () => {}
  page.requestSchedule = () => {}
  page.onInit()
  return { page, clock, state, values, storageWrites, storageDeletes, calls, source, maxActive: () => maxActive }
}

let cases = 0
function test(name, fn) {
  fn()
  cases++
  console.log('PASS', name)
}

for (const project of ['band', 'band_pro', 'circle_watch']) {
  const qr = require(path.join(root, project, 'src/common/qr.js'))
  test(project + ': release startup preserves real caches and credential', () => {
    const cache = {
      offline_cred: JSON.stringify(credential(32)),
      cache_schedule_week: JSON.stringify({ at: 123, msg: { days: ['real'] } }),
      cache_assignments: JSON.stringify({ at: 123, msg: { items: ['real'] } })
    }
    const f = fixture(project, { cache })
    f.clock.advance(1000)
    assert.equal(f.page.cred.authorInfo, credential(32).authorInfo)
    assert.deepEqual(Object.fromEntries(f.values), cache)
    assert.deepEqual(f.storageWrites, [])
    assert(!/injectTest|seedTestData|TEST_DATA|已注入联调数据/.test(f.source))
    f.page.onDestroy()
  })
  test(project + ': 144-byte incoming credential yields a 213-byte v10 QR', () => {
    const f = fixture(project)
    const c = credential()
    assert(f.page.validCred(c))
    f.page.handleMessage(JSON.stringify(c))
    assert.equal(f.page.cred.authorInfo.length, 288)
    assert.equal(JSON.parse(f.values.get('offline_cred')).authorInfo, c.authorInfo)
    const payload = Buffer.from(c.authorInfo + f.page.timeCrcHex(c.checksum, 1800000000) + '00'.repeat(64), 'hex')
    assert.equal(payload.length, 213)
    assert.equal(qr.encodeQr([...payload]).size, 57)
    assert.throws(() => qr.encodeQr(new Array(214).fill(0)), /too long/)
    f.page.onDestroy()
  })
  test(project + ': 145-byte credential rejected on receive and old QR cleared', () => {
    const f = fixture(project)
    f.page.saveCred(credential(32))
    f.page.qrPath = 'internal://old.png'
    f.page.handleMessage(JSON.stringify(credential(145)))
    assert.equal(f.page.cred, null)
    assert.equal(f.page.qrPath, '')
    assert.equal(f.page.signing, false)
    assert.equal(f.page.signBtnLabel, '同步授权')
    assert.match(f.page.qrHint, /144字节/)
    assert(!f.values.has('offline_cred'))
    f.page.onDestroy()
  })
  for (const bytes of [144, 145]) {
    test(project + ': cached ' + bytes + '-byte credential is revalidated', () => {
      const f = fixture(project, { cache: { offline_cred: JSON.stringify(credential(bytes)) } })
      f.clock.advance(0)
      if (bytes === 144) {
        assert(f.page.cred)
        assert(f.values.has('offline_cred'))
      } else {
        assert.equal(f.page.cred, null)
        assert.match(f.page.qrHint, /144字节/)
        assert(!f.values.has('offline_cred'))
      }
      f.page.onDestroy()
    })
  }
  test(project + ': malformed cached JSON is evicted with a resync hint', () => {
    const f = fixture(project, { cache: { offline_cred: '{broken' } })
    f.clock.advance(0)
    assert.equal(f.page.cred, null)
    assert.match(f.page.qrHint, /缓存无效/)
    assert(!f.values.has('offline_cred'))
    f.page.onDestroy()
  })
  test(project + ': malformed hex and numeric fields rejected; fractional expiry accepted', () => {
    const f = fixture(project)
    assert(f.page.validCred(credential()))
    for (const changes of [
      { authorInfo: '' }, { authorInfo: 'ABC' }, { authorInfo: 'GG' }, { authorInfo: 'AB'.repeat(2048) },
      { privateKey: '' }, { pubX: 'GG' }, { pubY: 'F'.repeat(128) },
      { checksum: -1 }, { checksum: 256 }, { checksum: 1.5 }, { checksum: NaN },
      { expiresAt: NaN }, { expiresAt: Infinity }, { expiresAt: '2000000000' }
    ]) assert.equal(f.page.validCred(Object.assign(credential(), changes)), false, JSON.stringify(changes))
    f.page.onDestroy()
  })
  test(project + ': signLocal rejects oversized in-memory credentials before signing', () => {
    const f = fixture(project)
    f.page.cred = credential(145)
    f.page.signLocal()
    assert.equal(f.page.signJob, null)
    assert.equal(f.page.signing, false)
    assert.match(f.page.qrHint, /144字节/)
    f.page.onDestroy()
  })
  test(project + ': late credential cache callback cannot resurrect a destroyed page', () => {
    const f = fixture(project, { cache: { offline_cred: JSON.stringify(credential()) }, storageDelay: 100 })
    f.page.onDestroy()
    f.clock.advance(1000)
    assert.equal(f.page.cred, null)
    assert.deepEqual(f.storageWrites, [])
  })

  for (const mode of [0, 1]) {
    for (const lifecycle of ['destroy', 'hide', 'hide-destroy', 'leave']) {
      test(project + ': brightness mode=' + mode + ' restores on ' + lifecycle, () => {
        const f = fixture(project, { mode })
        f.page.page = 2
        f.page.scheduleBrightness(true)
        f.clock.advance(500)
        assert.equal(f.state.value, 255)
        assert.equal(f.state.mode, 0)
        if (lifecycle === 'hide' || lifecycle === 'hide-destroy') f.page.onHide()
        if (lifecycle === 'destroy' || lifecycle === 'hide-destroy') f.page.onDestroy()
        if (lifecycle === 'leave') { f.page.page = 1; f.page.scheduleBrightness(false) }
        f.clock.advance(2000)
        assert.equal(f.state.mode, mode)
        assert.equal(f.state.value, 73)
        assert.equal(f.maxActive(), 1)
        f.page.onDestroy()
      })
    }
  }
  for (const method of ['getMode', 'getValue', 'setMode', 'setValue']) {
    for (const lifecycle of ['hide', 'destroy', 'hide-destroy']) {
      test(project + ': ' + lifecycle + ' invalidates in-flight ' + method, () => {
        const f = fixture(project, { delays: { [method]: 100 } })
        f.page.page = 2
        f.page.scheduleBrightness(true)
        f.clock.advance(500)
        if (lifecycle !== 'destroy') f.page.onHide()
        if (lifecycle !== 'hide') f.page.onDestroy()
        f.clock.advance(2000)
        assert.equal(f.state.mode, 1)
        assert.equal(f.state.value, 73)
        assert.equal(f.maxActive(), 1)
        f.page.onDestroy()
      })
    }
  }
  test(project + ': hide before the 500ms boost prevents all system writes', () => {
    const f = fixture(project)
    f.page.page = 2
    f.page.scheduleBrightness(true)
    f.clock.advance(100)
    f.page.onHide()
    f.clock.advance(1000)
    assert.deepEqual(f.calls, [])
    f.page.onDestroy()
  })
  test(project + ': hide-destroy while restore is in flight preserves cleanup', () => {
    const f = fixture(project, { delays: { setMode: 40, setValue: 40 } })
    f.page.page = 2
    f.page.scheduleBrightness(true)
    f.clock.advance(1000)
    f.page.onHide()
    f.page.onDestroy()
    f.clock.advance(2000)
    assert.equal(f.state.mode, 1)
    assert.equal(f.state.value, 73)
    assert.equal(f.maxActive(), 1)
  })
  test(project + ': rapid hide-show reentry serializes restore before a new snapshot', () => {
    const f = fixture(project, { delays: { setMode: 400, setValue: 400 } })
    f.page.page = 2
    f.page.scheduleBrightness(true)
    f.clock.advance(1500)
    f.page.onHide()
    f.page.onShow()
    f.clock.advance(3000)
    assert.equal(f.state.mode, 0)
    assert.equal(f.state.value, 255)
    f.page.onHide()
    f.page.onDestroy()
    f.clock.advance(2000)
    assert.equal(f.state.mode, 1)
    assert.equal(f.state.value, 73)
    assert.equal(f.maxActive(), 1)
  })
  test(project + ': failed boost rolls back manual mode and remains retryable', () => {
    const f = fixture(project, { failures: { setValue: 1 } })
    f.page.page = 2
    f.page.scheduleBrightness(true)
    f.clock.advance(1000)
    assert.equal(f.state.mode, 1)
    assert.equal(f.state.value, 73)
    f.page.scheduleBrightness(true)
    f.clock.advance(1000)
    assert.equal(f.state.value, 255)
    f.page.onDestroy()
    f.clock.advance(1000)
    assert.equal(f.state.mode, 1)
    assert.equal(f.state.value, 73)
  })
}
console.log(JSON.stringify({ result: 'PASS', scope: release ? 'release-bundles' : 'source-pages', projects: 3, cases }))
