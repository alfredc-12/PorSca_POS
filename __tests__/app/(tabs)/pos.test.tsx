import React from 'react';
import { Pressable, Text } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import PosScreen, { SEARCH_DEBOUNCE_MS } from '@/app/(tabs)/pos';
import SalesHoldsScreen from '@/app/(tabs)/sales-holds';
import CheckoutConflictScreen from '@/app/checkout-conflict';
import DeviceStorageRecoveryScreen from '@/app/device-storage-recovery';
import { ApiClient, ApiClientError } from '@/src/api/client';
import { AuthorityCheckout } from '@/src/api/checkoutAuthority';
import { CLEAR_UNDO_WINDOW_MS } from '@/src/domain/cart';
import { PosProvider, usePos } from '@/src/context/PosContext';
import { Product } from '@/src/types';
import { CheckoutHandle, CheckoutStorage, CheckoutStorageCorruptionError } from '@/src/domain/durableCheckout';

jest.mock('expo-router', () => ({
  __esModule: true,
  router: { push: jest.fn(), back: jest.fn(), replace: jest.fn() },
  useLocalSearchParams: () => ({}),
}));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

const { router } = jest.requireMock('expo-router') as { router: { push: jest.Mock; replace: jest.Mock } };

const single: Product = { id: '1', barcode: '4800000000019', name: 'Sardines 155g', price: 22, stock: 1, category: 'Snacks' };
const plenty: Product = { id: '2', barcode: '4800000000026', name: 'Instant Coffee 30g', price: 9, stock: 40, category: 'Beverages' };

/** Adds fixtures straight through the guarded context path, not through search. */
function SeedButton({ product, label }: { product: Product; label: string }) {
  const { addProductChecked } = usePos();
  return (
    <Pressable accessibilityLabel={label} onPress={() => addProductChecked(product)}>
      <Text>{label}</Text>
    </Pressable>
  );
}

const client = { isConfigured: true } as unknown as ApiClient;

/** A catalog client whose per-product reads drive the pre-checkout revalidation. */
function catalogClient({ products }: { products: Product[] }) {
  const byId = new Map(products.map((product) => [product.id, product]));
  return {
    isConfigured: true,
    getProduct: jest.fn(async (productId: string) => {
      const product = byId.get(productId);
      if (!product) {
        // Laravel answers an unknown product on `GET /products/:id` with a structured 404.
        throw new ApiClientError(`No product matches ${productId}.`, 404, 'not_found');
      }
      return product;
    }),
  } as unknown as ApiClient;
}

function renderPos(posClient: ApiClient = client) {
  return render(
    <PosProvider client={posClient}>
      <PosScreen />
      <SeedButton product={single} label="seed-single" />
      <SeedButton product={plenty} label="seed-plenty" />
    </PosProvider>,
  );
}

/** A catalog client whose per-line reads resolve only when the test says so. */
function deferredCatalogClient() {
  const pending = new Map<string, (product: Product) => void>();
  const getProduct = jest.fn((productId: string) => new Promise<Product>((resolve) => {
    pending.set(productId, resolve);
  }));
  return {
    client: { isConfigured: true, getProduct } as unknown as ApiClient,
    getProduct,
    resolve(productId: string, product: Product) {
      pending.get(productId)?.(product);
      pending.delete(productId);
    },
  };
}

describe('POS cart consistency', () => {
  beforeEach(() => {
    jest.useRealTimers();
    router.push.mockReset();
  });

  it('replaces inline resume links with a live Sales/Holds status card', async () => {
    const checkout: AuthorityCheckout = { id: 'hold-one', storeId: 'shop', state: 'open', revision: 1, amountCentavos: 2200, currency: 'PHP', items: [{ productId: 1, name: single.name, quantity: 1, unitPriceCentavos: 2200 }], attempts: [], sale: null, exceptions: [], history: [] };
    const posClient = {
      isConfigured: true,
      listCheckouts: jest.fn().mockResolvedValue({ items: [checkout, { ...checkout, id: 'hold-two' }], pagination: { current_page: 1, last_page: 1, total: 2 } }),
      getCheckout: jest.fn(async (id: string) => id === checkout.id ? checkout : { ...checkout, id: 'hold-two' }),
    } as unknown as ApiClient;
    const view = render(<PosProvider client={posClient}><PosScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId('pos-sales-holds-card')).toHaveTextContent(/2 active purchases/));
    expect(view.queryByLabelText('2 active sales or holds')).toBeNull();
    expect(view.queryByTestId('pos-resume-sale-hold-one')).toBeNull();
    fireEvent.press(view.getByTestId('pos-sales-holds-card'));
    expect(router.push).toHaveBeenCalledWith('/sales-holds');
  });

  it('reports the parked sale and keeps the edited cart when the cart changes during parking', async () => {
    const parked: AuthorityCheckout = { id: 'parked-one', storeId: 'shop', state: 'open', revision: 1, amountCentavos: 2200, currency: 'PHP', items: [{ productId: 1, name: single.name, quantity: 1, unitPriceCentavos: 2200 }], attempts: [], sale: null, exceptions: [], history: [] };
    const parkingClient = {
      isConfigured: true,
      createCheckout: jest.fn().mockResolvedValue(parked),
    } as unknown as ApiClient;
    let finishParkedWrite!: () => void;
    const store: CheckoutStorage = {
      load: async () => null,
      save: async value => { if (value?.parkedId) await new Promise<void>(resolve => { finishParkedWrite = resolve; }); },
    };
    const view = render(
      <PosProvider client={parkingClient} checkoutStore={store}>
        <PosScreen />
        <SeedButton product={single} label="seed-single" />
        <SeedButton product={plenty} label="seed-plenty" />
      </PosProvider>,
    );

    fireEvent.press(view.getByLabelText('seed-single'));
    fireEvent.press(view.getByTestId('pos-park-sale'));
    act(() => { fireEvent.press(view.getByTestId('confirm-park-sale')); });
    await waitFor(() => expect(finishParkedWrite).toBeDefined());

    fireEvent.press(view.getByLabelText('seed-plenty'));
    await act(async () => { finishParkedWrite(); });

    await waitFor(() => expect(view.getByTestId('cart-limit-notice')).toHaveTextContent(/sale was parked with the shop server/));
    expect(view.queryByTestId('confirm-park-sale')).toBeNull();
    expect(view.getByText('(2 items)')).toBeTruthy();
    await waitFor(() => expect(view.getByTestId('pos-sales-holds-card')).toHaveTextContent(/1 active purchase/));
  });

  it('describes each recoverable sale by its basket and amount while recovering its internal identity', async () => {
    const first: AuthorityCheckout = { id: 'internal-uuid-one', storeId: 'shop', state: 'payment_unresolved', revision: 1, amountCentavos: 4400, currency: 'PHP', items: [{ productId: 1, name: single.name, quantity: 2, unitPriceCentavos: 2200 }], attempts: [], sale: null, exceptions: [], history: [] };
    const second: AuthorityCheckout = { ...first, id: 'internal-uuid-two', state: 'ready_for_attempt', amountCentavos: 900, items: [{ productId: 2, name: plenty.name, quantity: 1, unitPriceCentavos: 900 }] };
    const checkouts = [first, second];
    const recoverCheckout = jest.fn(async (id: string) => checkouts.find(checkout => checkout.id === id)!);
    const recoveryClient = {
      isConfigured: true,
      listCheckouts: jest.fn().mockResolvedValue({ items: checkouts, pagination: { current_page: 1, last_page: 1, total: 2 } }),
      getCheckout: jest.fn(async (id: string) => checkouts.find(checkout => checkout.id === id)!),
      recoverCheckout,
      getProduct: jest.fn().mockResolvedValue({ ...plenty, id: '2' }),
      listProducts: jest.fn().mockResolvedValue([]),
    } as unknown as ApiClient;
    const checkoutStore: CheckoutStorage = { load: async () => null, save: async () => undefined };
    const view = render(<PosProvider client={recoveryClient} checkoutStore={checkoutStore}><SalesHoldsScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId(`checkout-card-${first.id}`)).toBeTruthy());
    expect(view.getByTestId(`resume-${second.id}`)).toBeTruthy();
    expect(view.getByTestId(`resume-${first.id}`)).toBeTruthy();
    expect(view.queryByText(/internal-uuid|payment_unresolved|ready_for_attempt/)).toBeNull();
    await act(async () => { fireEvent.press(view.getByTestId(`resume-${second.id}`)); });
    expect(recoverCheckout).toHaveBeenCalledTimes(1);
    expect(recoverCheckout).toHaveBeenCalledWith(second.id);
    expect(router.push).toHaveBeenCalledWith('/checkout');
  });

  it('requires an attributed reason and confirmation to discard a corrupt identity after empty discovery', async () => {
    const store: CheckoutStorage = {
      load: jest.fn().mockRejectedValue(new CheckoutStorageCorruptionError('legacy basket [[null,1]]')),
      save: jest.fn(async (_handle: CheckoutHandle | null) => undefined),
    };
    const recoveryClient = {
      isConfigured: true,
      baseUrl: 'https://shop.test/api/v1',
      listCheckouts: jest.fn().mockResolvedValue({ items: [], pagination: { current_page: 1, last_page: 1, total: 0 } }),
    } as unknown as ApiClient;
    const view = render(<PosProvider client={recoveryClient} checkoutStore={store}><DeviceStorageRecoveryScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId('review-storage-discard')).toBeTruthy());
    fireEvent.press(view.getByTestId('review-storage-discard'));
    expect(view.queryByTestId('confirm-storage-discard')).toBeNull();
    fireEvent.changeText(view.getByTestId('storage-discard-reason'), 'Operator approved discard');
    fireEvent.press(view.getByTestId('review-storage-discard'));
    fireEvent.press(view.getByTestId('confirm-storage-discard'));
    await waitFor(() => expect(store.save).toHaveBeenCalledWith(null));
    expect(view.getByText(/Reason provided: Operator approved discard/)).toBeTruthy();
    expect(view.getByText(/does not confirm whether money was collected/)).toBeTruthy();
  });

  it('shows accurate subtotal and total without an unsupported discount row', async () => {
    const view = renderPos();

    expect(view.queryByText(/discount/i)).toBeNull();
    expect(view.getByText('Subtotal (0 items)')).toBeTruthy();
    expect(view.getByText('Total')).toBeTruthy();
    expect(view.getAllByText('₱0.00')).toHaveLength(2);

    fireEvent.press(view.getByLabelText('seed-plenty'));
    fireEvent.press(view.getByLabelText('Increase Instant Coffee 30g'));

    await waitFor(() => expect(view.getByText('Subtotal (2 items)')).toBeTruthy());
    // One line amount plus the subtotal and total, all reflecting two units.
    expect(view.getAllByText('₱18.00')).toHaveLength(3);
    expect(view.queryByText(/discount/i)).toBeNull();
  });

  it('surfaces the stock limit on the cart "+" instead of a silent no-op', async () => {
    const view = renderPos();

    fireEvent.press(view.getByLabelText('seed-single'));
    await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());

    fireEvent.press(view.getByLabelText('Increase Sardines 155g'));

    await waitFor(() => expect(view.getByTestId('cart-limit-notice')).toBeTruthy());
    expect(view.getByTestId('cart-limit-notice')).toHaveTextContent(/already has 1/);
    // The quantity did not move.
    expect(view.getByText('(1 item)')).toBeTruthy();
  });

  it('clears the limit notice when an add succeeds again', async () => {
    const view = renderPos();

    fireEvent.press(view.getByLabelText('seed-single'));
    fireEvent.press(view.getByLabelText('seed-plenty'));
    await waitFor(() => expect(view.getByText('Instant Coffee 30g')).toBeTruthy());

    fireEvent.press(view.getByLabelText('Increase Sardines 155g'));
    await waitFor(() => expect(view.getByTestId('cart-limit-notice')).toBeTruthy());

    fireEvent.press(view.getByLabelText('Increase Instant Coffee 30g'));
    await waitFor(() => expect(view.queryByTestId('cart-limit-notice')).toBeNull());
  });

  it('drops the line when the last unit is decremented', async () => {
    const view = renderPos();

    fireEvent.press(view.getByLabelText('seed-single'));
    await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());

    fireEvent.press(view.getByLabelText('Decrease Sardines 155g'));

    await waitFor(() => expect(view.queryByText('Sardines 155g')).toBeNull());
    expect(view.getByText('Your cart is ready for a new sale')).toBeTruthy();
  });

  it('clears the stock limit notice when cart quantity is reduced or emptied', async () => {
    const view = renderPos();

    fireEvent.press(view.getByLabelText('seed-single'));
    await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());

    fireEvent.press(view.getByLabelText('Increase Sardines 155g'));
    await waitFor(() => expect(view.getByTestId('cart-limit-notice')).toHaveTextContent(/already has 1/));

    fireEvent.press(view.getByLabelText('Decrease Sardines 155g'));
    await waitFor(() => expect(view.queryByTestId('cart-limit-notice')).toBeNull());
    expect(view.getByText('(0 items)')).toBeTruthy();
    expect(view.getByText('Your cart is ready for a new sale')).toBeTruthy();
  });

  it('clears the whole cart immediately and offers a five-second undo', async () => {
    jest.useFakeTimers();
    try {
      const view = renderPos();

      fireEvent.press(view.getByLabelText('seed-single'));
      fireEvent.press(view.getByLabelText('seed-plenty'));
      await act(async () => { await Promise.resolve(); });
      expect(view.getByText('(2 items)')).toBeTruthy();

      fireEvent.press(view.getByText('Clear All'));

      await waitFor(() => expect(view.getByTestId('cart-undo-banner')).toBeTruthy());
      expect(view.getByTestId('cart-undo-banner')).toHaveTextContent(/Cart cleared \(2 items\)/);
      expect(view.queryByText('Sardines 155g')).toBeNull();

      fireEvent.press(view.getByTestId('cart-undo-button'));

      await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());
      expect(view.getByText('Instant Coffee 30g')).toBeTruthy();
      expect(view.queryByTestId('cart-undo-banner')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops the undo offer when its window closes', async () => {
    jest.useFakeTimers();
    try {
      const view = renderPos();

      fireEvent.press(view.getByLabelText('seed-plenty'));
      fireEvent.press(view.getByText('Clear All'));
      await waitFor(() => expect(view.getByTestId('cart-undo-banner')).toBeTruthy());

      act(() => jest.advanceTimersByTime(CLEAR_UNDO_WINDOW_MS));

      await waitFor(() => expect(view.queryByTestId('cart-undo-banner')).toBeNull());
      expect(view.getByText('Your cart is ready for a new sale')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('sales holds cancellation marker failures', () => {
  const hold: AuthorityCheckout = { id: 'hold-one', storeId: 'shop', state: 'open', revision: 1, amountCentavos: 2200, currency: 'PHP', items: [{ productId: 1, name: single.name, quantity: 1, unitPriceCentavos: 2200 }], attempts: [], sale: null, exceptions: [], history: [] };
  const cancelled: AuthorityCheckout = { ...hold, state: 'abandoned' };
  const failureNotice = /Cancellation was accepted by the shop server/;

  function clientFor(checkout: AuthorityCheckout) {
    return {
      isConfigured: true,
      baseUrl: 'https://shop.test/api/v1',
      listCheckouts: jest.fn().mockResolvedValue({ items: [checkout], pagination: { current_page: 1, last_page: 1, total: 1 } }),
      getCheckout: jest.fn().mockResolvedValue(checkout),
      abandonCheckout: jest.fn().mockResolvedValue({ ...checkout, state: 'abandoned' }),
    } as unknown as ApiClient;
  }

  const unwritableStore: CheckoutStorage = {
    load: async () => ({ parkedId: hold.id }),
    save: async () => { throw new Error('storage unavailable'); },
  };

  beforeEach(() => {
    router.push.mockReset();
    router.replace.mockReset();
  });

  it('reports a server-confirmed cancellation whose local marker could not be cleared', async () => {
    const view = render(<PosProvider client={clientFor(hold)} checkoutStore={unwritableStore}><SalesHoldsScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId(`cancel-${hold.id}`)).toBeTruthy());

    fireEvent.press(view.getByTestId(`cancel-${hold.id}`));
    fireEvent.changeText(view.getByLabelText('Cancellation reason'), 'Customer changed their mind');
    await act(async () => { fireEvent.press(view.getByRole('button', { name: 'Send cancellation' })); });

    await waitFor(() => expect(view.getByText(failureNotice)).toBeTruthy());
    expect(view.getByLabelText('Status: Cancelled')).toBeTruthy();
    expect(view.getByText('0 active sales or holds')).toBeTruthy();
  });

  it('reports a clear-cancelled failure that only affected the local marker', async () => {
    const view = render(<PosProvider client={clientFor(cancelled)} checkoutStore={unwritableStore}><SalesHoldsScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId(`clear-cancelled-${cancelled.id}`)).toBeTruthy());

    fireEvent.press(view.getByTestId(`clear-cancelled-${cancelled.id}`));

    await waitFor(() => expect(view.getByText(failureNotice)).toBeTruthy());
  });

  it('reports a server-confirmed conflict cancellation whose local marker could not be cleared', async () => {
    const view = render(<PosProvider client={clientFor(hold)} checkoutStore={unwritableStore}><CheckoutConflictScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId('cancel-earlier-keep-cart')).toBeTruthy());

    fireEvent.press(view.getByTestId('cancel-earlier-keep-cart'));
    fireEvent.changeText(view.getByLabelText('Cancellation reason'), 'Customer changed their mind');
    await act(async () => { fireEvent.press(view.getByRole('button', { name: 'Cancel earlier purchase' })); });

    await waitFor(() => expect(view.getByText(failureNotice)).toBeTruthy());
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('reports a conflict clear-cancelled failure that only affected the local marker', async () => {
    const view = render(<PosProvider client={clientFor(cancelled)} checkoutStore={unwritableStore}><CheckoutConflictScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId('clear-cancelled-purchase')).toBeTruthy());

    fireEvent.press(view.getByTestId('clear-cancelled-purchase'));

    await waitFor(() => expect(view.getByText(failureNotice)).toBeTruthy());
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('does not offer Clear cancelled for a cancelled purchase this device does not own', async () => {
    const store: CheckoutStorage = { load: async () => null, save: async () => undefined };
    const view = render(<PosProvider client={clientFor(cancelled)} checkoutStore={store}><SalesHoldsScreen /></PosProvider>);
    await waitFor(() => expect(view.getByTestId(`checkout-card-${cancelled.id}`)).toBeTruthy());

    expect(view.queryByTestId(`clear-cancelled-${cancelled.id}`)).toBeNull();
    expect(view.getByLabelText('Status: Cancelled')).toBeTruthy();
  });

  it('does not offer clearing a cancelled purchase the conflict screen does not own', async () => {
    const store: CheckoutStorage = { load: async () => null, save: async () => undefined };
    const view = render(<PosProvider client={clientFor(cancelled)} checkoutStore={store}><CheckoutConflictScreen /></PosProvider>);
    await waitFor(() => expect(view.getByText('This purchase cannot be resumed here.')).toBeTruthy());

    expect(view.queryByTestId('clear-cancelled-purchase')).toBeNull();
    expect(view.getByRole('button', { name: 'Back to Sales/Holds' })).toBeTruthy();
  });
});

describe('POS search', () => {
  beforeEach(() => {
    router.push.mockReset();
  });
  it('turns eight keystrokes into at most two catalog reads', async () => {
    jest.useFakeTimers();
    try {
      const listProducts = jest.fn().mockResolvedValue([]);
      const searchClient = { isConfigured: true, listProducts } as unknown as ApiClient;
      const view = render(
        <PosProvider client={searchClient}>
          <PosScreen />
        </PosProvider>,
      );
      const input = view.getByTestId('pos-search-input');

      for (const value of ['s', 'sa', 'sar', 'sard', 'sardi', 'sardin', 'sardine', 'sardines']) {
        fireEvent.changeText(input, value);
        await act(async () => {
          jest.advanceTimersByTime(40);
          await Promise.resolve();
        });
      }
      await act(async () => {
        jest.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
        await Promise.resolve();
      });

      expect(listProducts.mock.calls.length).toBeLessThanOrEqual(2);
      expect(listProducts).toHaveBeenLastCalledWith({ search: 'sardines' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('reveals every match in batches and adds a product beyond the first five', async () => {
    const products = Array.from({ length: 12 }, (_, index) => ({
      ...plenty, id: `coffee-${index}`, name: `Coffee ${index + 1}`,
    }));
    const listProducts = jest.fn().mockResolvedValue(products);
    const view = renderPos({ isConfigured: true, listProducts } as unknown as ApiClient);
    const input = view.getByTestId('pos-search-input');
    expect(view.queryByLabelText('Show more products')).toBeNull();
    fireEvent.changeText(input, 'Coffee');
    await waitFor(() => expect(view.getAllByTestId('search-result')).toHaveLength(5));
    expect(view.getByText('Showing 5 of 12 matches')).toBeTruthy();
    expect(view.queryByLabelText('Add Coffee 6')).toBeNull();
    const reads = listProducts.mock.calls.length;

    fireEvent.press(view.getByLabelText('Show more products'));
    expect(view.getAllByTestId('search-result')).toHaveLength(10);
    fireEvent.press(view.getByLabelText('Show more products'));
    expect(view.getAllByTestId('search-result')).toHaveLength(12);
    expect(view.getByText('Showing 12 of 12 matches')).toBeTruthy();
    expect(view.queryByLabelText('Show more products')).toBeNull();
    expect(listProducts).toHaveBeenCalledTimes(reads);

    fireEvent.press(view.getByLabelText('Add Coffee 12'));
    await waitFor(() => expect(view.getByText('(1 item)')).toBeTruthy());
    expect(view.getByText('Coffee 12')).toBeTruthy();
    expect(input.props.value).toBe('');
    expect(view.queryAllByTestId('search-result')).toHaveLength(0);

    fireEvent.changeText(input, 'Coffee');
    await waitFor(() => expect(view.getAllByTestId('search-result')).toHaveLength(5));
    fireEvent.press(view.getByLabelText('Show more products'));
    fireEvent.changeText(input, 'Coffee 1');
    await waitFor(() => expect(listProducts).toHaveBeenLastCalledWith({ search: 'Coffee 1' }));
    await waitFor(() => {
      expect(view.getAllByTestId('search-result')).toHaveLength(5);
      expect(view.getByText('Showing 5 of 12 matches')).toBeTruthy();
    });
  }, 15000);

  it.each([1, 5])('does not offer Show more for %i matches', async (count) => {
    const listProducts = jest.fn().mockResolvedValue(Array.from({ length: count }, (_, index) => ({
      ...plenty, id: `coffee-${index}`, name: `Coffee ${index + 1}`,
    })));
    const view = renderPos({ isConfigured: true, listProducts } as unknown as ApiClient);
    fireEvent.changeText(view.getByTestId('pos-search-input'), 'Coffee');
    await waitFor(() => expect(view.getAllByTestId('search-result')).toHaveLength(count));
    expect(view.queryByLabelText('Show more products')).toBeNull();
  });

  it('asks for an exact barcode read when the query looks like a barcode', async () => {
    const listProducts = jest.fn().mockResolvedValue([]);
    const searchClient = { isConfigured: true, listProducts } as unknown as ApiClient;
    const view = render(
      <PosProvider client={searchClient}>
        <PosScreen />
      </PosProvider>,
    );

    fireEvent.changeText(view.getByTestId('pos-search-input'), '4800010000011');

    await waitFor(() => expect(listProducts).toHaveBeenCalledWith({ barcode: '4800010000011' }));
  });

  it('labels an offline demo result without a Laravel status as low stock by the default threshold', async () => {
    const offline = { isConfigured: false } as unknown as ApiClient;
    const view = render(
      <PosProvider client={offline} demoCatalogEnabled>
        <PosScreen />
      </PosProvider>,
    );

    fireEvent.changeText(view.getByTestId('pos-search-input'), 'Piattos');

    await waitFor(() => expect(view.getByTestId('search-result')).toBeTruthy());
    expect(view.getByText('Low stock (8) • ₱20.00')).toBeTruthy();
  });
});

describe('POS pre-checkout revalidation', () => {
  beforeEach(() => {
    jest.useRealTimers();
    router.push.mockReset();
  });

  it('goes straight to checkout when the catalog agrees with the cart', async () => {
    const view = renderPos(catalogClient({ products: [single, plenty] }));

    fireEvent.press(view.getByLabelText('seed-single'));
    await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());
    fireEvent.press(view.getByTestId('proceed-to-payment'));

    await waitFor(() => expect(router.push).toHaveBeenCalledWith({ pathname: '/checkout', params: { method: 'cash' } }));
    expect(view.queryByTestId('cart-review-sheet')).toBeNull();
  });

  it('shows a price change and applies the authoritative price before checkout', async () => {
    const view = renderPos(catalogClient({ products: [{ ...plenty, price: 27 }] }));

    fireEvent.press(view.getByLabelText('seed-plenty'));
    fireEvent.press(view.getByLabelText('seed-plenty'));
    await waitFor(() => expect(view.getByText('(2 items)')).toBeTruthy());

    fireEvent.press(view.getByTestId('proceed-to-payment'));

    await waitFor(() => expect(view.getByTestId('cart-review-sheet')).toBeTruthy());
    expect(view.getByTestId('cart-review-change-price')).toHaveTextContent(/Price changed from ₱9.00 to ₱27.00/);
    expect(router.push).not.toHaveBeenCalled();

    fireEvent.press(view.getByTestId('cart-review-apply'));

    await waitFor(() => expect(router.push).toHaveBeenCalledWith({ pathname: '/checkout', params: { method: 'cash' } }));
    await waitFor(() => expect(view.getAllByText('₱54.00').length).toBeGreaterThan(0));
  });

  it('blocks a short-stock cart and clamps the quantity when the cashier accepts', async () => {
    const view = renderPos(catalogClient({ products: [{ ...plenty, stock: 1, stockStatus: 'low_stock' }] }));

    fireEvent.press(view.getByLabelText('seed-plenty'));
    fireEvent.press(view.getByLabelText('seed-plenty'));
    await waitFor(() => expect(view.getByText('(2 items)')).toBeTruthy());

    fireEvent.press(view.getByTestId('proceed-to-payment'));

    await waitFor(() => expect(view.getByTestId('cart-review-sheet')).toBeTruthy());
    expect(view.getByTestId('cart-review-message')).toHaveTextContent(/less stock than the cart asks for/);
    expect(view.getByTestId('cart-review-change-stock')).toHaveTextContent(/Only 1 left in stock, but this cart has 2/);

    fireEvent.press(view.getByTestId('cart-review-apply'));

    await waitFor(() => expect(router.push).toHaveBeenCalled());
    await waitFor(() => expect(view.getAllByText('₱9.00').length).toBeGreaterThan(0));
    expect(view.getByText('(1 item)')).toBeTruthy();
  });

  it('removes a line whose product left the catalog', async () => {
    const view = renderPos(catalogClient({ products: [plenty] }));

    fireEvent.press(view.getByLabelText('seed-single'));
    fireEvent.press(view.getByLabelText('seed-plenty'));
    await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());

    fireEvent.press(view.getByTestId('proceed-to-payment'));

    await waitFor(() => expect(view.getByTestId('cart-review-change-removed')).toBeTruthy());
    expect(view.getByTestId('cart-review-message')).toHaveTextContent(/no longer in the catalog/);

    fireEvent.press(view.getByTestId('cart-review-apply'));

    await waitFor(() => expect(view.queryByText('Sardines 155g')).toBeNull());
    expect(view.getByText('Instant Coffee 30g')).toBeTruthy();
  });

  it('keeps the cart and explains itself when prices cannot be confirmed', async () => {
    const unreachable = {
      isConfigured: true,
      getProduct: jest.fn().mockRejectedValue(new ApiClientError('Unable to reach PorSca API: timeout')),
    } as unknown as ApiClient;
    const view = renderPos(unreachable);

    fireEvent.press(view.getByLabelText('seed-single'));
    await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());

    fireEvent.press(view.getByTestId('proceed-to-payment'));

    await waitFor(() => expect(view.getByTestId('cart-limit-notice')).toHaveTextContent(/could not be confirmed/));
    expect(view.getByText('Sardines 155g')).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('returns to the cart without applying anything when the review is dismissed', async () => {
    const view = renderPos(catalogClient({ products: [{ ...single, price: 30 }] }));

    fireEvent.press(view.getByLabelText('seed-single'));
    fireEvent.press(view.getByTestId('proceed-to-payment'));
    await waitFor(() => expect(view.getByTestId('cart-review-sheet')).toBeTruthy());

    fireEvent.press(view.getByTestId('cart-review-dismiss'));

    await waitFor(() => expect(view.queryByTestId('cart-review-sheet')).toBeNull());
    expect(router.push).not.toHaveBeenCalled();
    expect(view.getAllByText('₱22.00').length).toBeGreaterThan(0);
  });

  it('disables checkout and keeps the cart editable while Laravel is not configured', async () => {
    const offline = { isConfigured: false } as unknown as ApiClient;
    const view = renderPos(offline);

    fireEvent.press(view.getByLabelText('seed-single'));
    await waitFor(() => expect(view.getByText('Sardines 155g')).toBeTruthy());
    expect(view.getByTestId('offline-checkout-notice')).toHaveTextContent(/nothing is recorded locally/);

    fireEvent.press(view.getByTestId('proceed-to-payment'));
    // The checkout action is unavailable while no sale can be recorded by Laravel.
    expect(router.push).not.toHaveBeenCalled();
    expect(view.queryByTestId('cart-review-sheet')).toBeNull();

    // The cart is still editable while offline.
    fireEvent.press(view.getByLabelText('Increase Sardines 155g'));
    await waitFor(() => expect(view.getByTestId('cart-limit-notice')).toHaveTextContent(/already has 1/));
  });

  it('re-reads the cart when an edit lands while prices are being checked', async () => {
    const catalog = deferredCatalogClient();
    const view = renderPos(catalog.client);

    fireEvent.press(view.getByLabelText('seed-plenty'));
    await waitFor(() => expect(view.getByText('(1 item)')).toBeTruthy());

    fireEvent.press(view.getByTestId('proceed-to-payment'));
    await waitFor(() => expect(catalog.getProduct).toHaveBeenCalledTimes(1));

    // The cashier edits the cart while the line read is in flight.
    fireEvent.press(view.getByLabelText('Increase Instant Coffee 30g'));
    await waitFor(() => expect(view.getByText('(2 items)')).toBeTruthy());

    // The first read only describes the pre-edit cart, so it must be discarded
    // rather than used to reach checkout (defect F2).
    await act(async () => {
      catalog.resolve(plenty.id, { ...plenty, stock: 40 });
    });
    expect(router.push).not.toHaveBeenCalled();

    // The edited cart is re-read before anything is handed to checkout.
    await waitFor(() => expect(catalog.getProduct).toHaveBeenCalledTimes(2));
    await act(async () => {
      catalog.resolve(plenty.id, { ...plenty, stock: 40 });
    });

    await waitFor(() => expect(router.push).toHaveBeenCalledWith({ pathname: '/checkout', params: { method: 'cash' } }));
  });

  it('re-validates a cart edited while the review sheet is open instead of applying the stale review', async () => {
    const view = renderPos(catalogClient({ products: [{ ...plenty, price: 27 }] }));

    fireEvent.press(view.getByLabelText('seed-plenty'));
    await waitFor(() => expect(view.getByText('(1 item)')).toBeTruthy());

    fireEvent.press(view.getByTestId('proceed-to-payment'));
    await waitFor(() => expect(view.getByTestId('cart-review-sheet')).toBeTruthy());
    expect(router.push).not.toHaveBeenCalled();

    // The cashier increases the quantity while the review is on screen.
    fireEvent.press(view.getByLabelText('seed-plenty'));
    await waitFor(() => expect(view.getByText('(2 items)')).toBeTruthy());

    // Accepting re-reads the edited cart; the stale appliedLines must not
    // overwrite the new quantity or continue with an unvalidated cart (F2).
    fireEvent.press(view.getByTestId('cart-review-apply'));
    await waitFor(() => expect(view.queryByTestId('cart-review-sheet')).toBeNull());
    expect(router.push).not.toHaveBeenCalled();
    expect(view.getByText('(2 items)')).toBeTruthy();

    // The fresh review covers the edited cart; accepting it continues.
    await waitFor(() => expect(view.getByTestId('cart-review-sheet')).toBeTruthy());
    fireEvent.press(view.getByTestId('cart-review-apply'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith({ pathname: '/checkout', params: { method: 'cash' } }));
    await waitFor(() => expect(view.getAllByText('₱54.00').length).toBeGreaterThan(0));
    expect(view.getByText('(2 items)')).toBeTruthy();
  });
});
