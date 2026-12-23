const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');

const web = path.resolve(__dirname, '../../web');
const webRequire = createRequire(path.join(web, 'package.json'));
const sfcEntry = webRequire.resolve('vue/compiler-sfc');
const compiler = require(sfcEntry);
const compilerRequire = createRequire(createRequire(sfcEntry).resolve('@vue/compiler-sfc'));
const postcss = compilerRequire('postcss');

function readModalRules() {
  const filename = path.join(web, 'src/components/ConfirmModal.vue');
  const { descriptor, errors } = compiler.parse(fs.readFileSync(filename, 'utf8'), { filename });
  assert.deepEqual(errors, []);
  const compiled = compiler.compileStyle({
    filename,
    id: 'data-v-mobile-confirm-test',
    source: descriptor.styles[0].content,
    scoped: descriptor.styles[0].scoped,
  });
  assert.deepEqual(compiled.errors, []);
  return postcss.parse(compiled.code);
}

function declarationsFor(css, selector, media) {
  const declarations = new Map();
  const scopedSelector = `${selector}[data-v-mobile-confirm-test]`;
  css.walkRules(scopedSelector, (rule) => {
    if (rule.parent.params === media)
      rule.walkDecls(decl => declarations.set(decl.prop, decl.value));
  });
  return declarations;
}

test('确认弹窗垂直居中，仅在底部导航可见的区间为导航额外留空', () => {
  const css = readModalRules();
  const overlay = '.confirm-modal-overlay';
  css.walkRules(`${overlay}[data-v-mobile-confirm-test]`, (rule) => {
    if (rule.parent.params === '(height < 16rem)') return;
    rule.walkDecls('align-items', decl => assert.equal(decl.value, 'center', '窄屏弹窗应垂直居中'));
  });
  const base = declarationsFor(css, overlay);
  assert.equal(base.get('align-items'), 'center');
  for (const edge of ['top', 'right', 'bottom', 'left'])
    assert.match(base.get('padding') ?? '', new RegExp(`env\\(safe-area-inset-${edge}\\)`));

  const navigation = declarationsFor(css, overlay, '(width < 1024px) and (height >= 32rem)');
  assert.match(navigation.get('padding-bottom') ?? '', /3\.64rem.*env\(safe-area-inset-bottom\)/,
    '导航可见时应额外留出导航高度和底部安全区');
  const shortViewport = declarationsFor(css, overlay, '(height < 32rem)');
  assert.equal(shortViewport.has('padding-bottom'), false, '矮屏无导航时应释放这段空间');
});

test('长确认文案在限高的弹窗正文内滚动，操作区保留自身高度', () => {
  const css = readModalRules();
  const panel = declarationsFor(css, '.confirm-modal');
  const content = declarationsFor(css, '.confirm-modal-content');
  const actions = declarationsFor(css, '.confirm-modal-actions');

  assert.equal(panel.get('max-height'), '100%', '弹窗应受带安全内边距的可用区域限高');
  assert.equal(panel.get('display'), 'flex');
  assert.equal(panel.get('flex-direction'), 'column');
  assert.equal(content.get('min-height'), '0');
  assert.equal(content.get('overflow-y'), 'auto');
  assert.equal(actions.get('flex'), 'none');
  assert.equal(declarationsFor(css, '.confirm-modal-button').get('min-height'), '44px');
});

test('视口矮到放不下操作区时，允许滚动整个弹窗', () => {
  const css = readModalRules();
  const viewport = '(height < 16rem)';
  const overlay = declarationsFor(css, '.confirm-modal-overlay', viewport);
  assert.equal(overlay.get('overflow-y'), 'auto');
  assert.equal(overlay.get('align-items'), 'flex-start');
  assert.equal(declarationsFor(css, '.confirm-modal', viewport).get('max-height'), 'none');
});
