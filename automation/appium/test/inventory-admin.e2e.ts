import { beforeEach } from 'mocha';
import {
  androidDriver,
  appiumTest,
  assertEqual,
  byDescription,
  byId,
  byText,
  closeKeyboard,
  prepareAppiumCase,
  readStock,
  reveal,
  scrollToTop,
  selectTab,
  tap,
  tapElement,
} from './support/appium';
import { productText } from './support/fixtures';

beforeEach(prepareAppiumCase);

async function openFixtureEditor() {
  await selectTab('tab-inventory');
  await byId('inventory-search-input').waitForDisplayed();
  const inventorySearch = byId('inventory-search-input');
  await inventorySearch.setValue(productText);
  await closeKeyboard();
  await tapElement(byDescription(`Edit ${productText}`));
  await byId('product-name-input').waitForDisplayed();
  // Let Modal onShow auto-focus + keyboard layout settle before scrolling inside the editor.
  await androidDriver().pause(800);
}

async function revealStockInput() {
  await reveal(byId('product-stock-input'));
  await androidDriver().pause(400);
  if (!(await byId('product-stock-input').isDisplayed().catch(() => false))) {
    await reveal(byId('product-stock-input'));
    await androidDriver().pause(400);
  }
  return byId('product-stock-input');
}

async function saveStock(value: number) {
  const input = await revealStockInput();
  await input.click();
  await input.clearValue().catch(() => undefined);
  await input.setValue(String(value));
  await tap('save-product-button');
  await byId('product-stock-input').waitForDisplayed({ reverse: true });
  await (await reveal(byText(`(${value})`))).waitForDisplayed();
}

describe('admin inventory controls', () => {
  appiumTest('admin can open product management from inventory', async () => {
    await selectTab('tab-inventory');
    await byText('Manage your products and stock levels').waitForDisplayed();
    await (await reveal(byDescription('Add product'))).waitForDisplayed();
    await scrollToTop();
    await byId('inventory-search-input').setValue(productText);
    await closeKeyboard();
    await tapElement(byDescription(`Edit ${productText}`));
    await byId('product-name-input').waitForDisplayed();
    await (await reveal(byId('product-barcode-input'))).waitForDisplayed();
    await (await reveal(byId('edit-barcode-button'))).waitForDisplayed();
    await tapElement(byDescription('Close product editor'));
    await byId('product-name-input').waitForDisplayed({ reverse: true });
  });

  appiumTest('admin stock edits are reflected in inventory and restored to the fixture value', async () => {
    await openFixtureEditor();
    const input = await revealStockInput();
    const originalText = await input.getText();
    const originalStock = readStock(`(${originalText})`);
    const changedStock = originalStock < 999999999 ? originalStock + 1 : originalStock - 1;

    try {
      await saveStock(changedStock);
      await assertEqual(readStock(await (await reveal(byText(`(${changedStock})`))).getText()), changedStock, 'Saved inventory stock');
    } finally {
      if (!(await byId('product-stock-input').isDisplayed().catch(() => false))) {
        await openFixtureEditor();
      }
      await saveStock(originalStock);
    }
  });
});
