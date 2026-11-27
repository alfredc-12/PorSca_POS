import { beforeEach } from 'mocha';
import {
  androidDriver,
  appiumTest,
  assertEqual,
  byDescription,
  byId,
  prepareAppiumCase,
  readMoney,
  searchAndSelect,
  tapElement,
  visibleText,
} from './support/appium';
import { productSearch, productText } from './support/fixtures';

beforeEach(prepareAppiumCase);

async function waitForQuantity(expected: string, buttonDescription: string) {
  const readQty = () => visibleText(byId('cart-quantity'));
  await tapElement(byDescription(buttonDescription));
  const changed = await androidDriver()
    .waitUntil(async () => (await readQty()) === expected, { timeout: 3000, timeoutMsg: '' })
    .then(() => true, () => false);
  if (!changed) {
    await tapElement(byDescription(buttonDescription));
    await androidDriver().waitUntil(
      async () => (await readQty()) === expected,
      { timeout: 5000, timeoutMsg: `Quantity did not change to ${expected} after tapping ${buttonDescription}.` },
    );
  }
}

describe('POS cart totals', () => {
  appiumTest('recalculates line, subtotal, and total as quantity changes', async () => {
    await searchAndSelect(productSearch);
    const unitPrice = readMoney(await visibleText(byId('cart-unit-price')));

    assertEqual(await visibleText(byId('cart-quantity')), '1', 'Initial cart quantity');
    assertEqual(readMoney(await visibleText(byId('cart-line-total'))), unitPrice, 'Single-unit line total');
    assertEqual(readMoney(await visibleText(byId('cart-subtotal'))), unitPrice, 'Single-unit subtotal');
    assertEqual(readMoney(await visibleText(byId('cart-total'))), unitPrice, 'Single-unit total');

    await waitForQuantity('2', `Increase ${productText}`);
    assertEqual(await visibleText(byId('cart-quantity')), '2', 'Quantity after increment');
    assertEqual(readMoney(await visibleText(byId('cart-line-total'))), unitPrice * 2, 'Two-unit line total');
    assertEqual(readMoney(await visibleText(byId('cart-subtotal'))), unitPrice * 2, 'Two-unit subtotal');
    assertEqual(readMoney(await visibleText(byId('cart-total'))), unitPrice * 2, 'Two-unit total');

    await waitForQuantity('1', `Decrease ${productText}`);
    assertEqual(await visibleText(byId('cart-quantity')), '1', 'Quantity after decrement');
    assertEqual(readMoney(await visibleText(byId('cart-line-total'))), unitPrice, 'Restored line total');
    assertEqual(readMoney(await visibleText(byId('cart-subtotal'))), unitPrice, 'Restored subtotal');
    assertEqual(readMoney(await visibleText(byId('cart-total'))), unitPrice, 'Restored total');
  });
});
