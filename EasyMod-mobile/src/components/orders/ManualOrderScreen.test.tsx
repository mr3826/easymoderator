import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { ManualOrderScreen } from './ManualOrderScreen';
import i18n from '@/i18n';

const mockPush = jest.fn();
const mockMutateCreate = jest.fn();
const mockUseProducts = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock('@/hooks/useOrders', () => ({
  useCreateManualOrder: () => ({
    mutate: mockMutateCreate,
    isPending: false,
  }),
}));

jest.mock('@/hooks/useProducts', () => ({
  useProducts: (...args: unknown[]) => mockUseProducts(...args),
}));

const productsResult = (products: unknown[]) => ({
  isLoading: false,
  data: { products, pagination: { page: 1, limit: 20, total_items: products.length, total_pages: 1 } },
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockUseProducts.mockReturnValue(productsResult([
    {
      id: 'prod-1', name: 'Leather Wallet', price: 850, quantity: 12,
      in_stock: true, stock_status: 'in_stock', variants: [],
    },
    {
      id: 'prod-2', name: 'Shirt', price: 600, quantity: 5,
      in_stock: true, stock_status: 'in_stock',
      variants: [
        { id: 'var-1', option_name: 'Size', option_value: 'M', price: 600, quantity: 3 },
        { id: 'var-2', option_name: 'Size', option_value: 'L', price: 650, quantity: 2 },
      ],
    },
  ]));
  await i18n.changeLanguage('en');
});

describe('ManualOrderScreen component', () => {
  test('renders manual order fields with the catalog picker (M08 ORD-11)', () => {
    render(<ManualOrderScreen />);

    expect(screen.getByTestId('mobile-manual-phone-input')).toBeTruthy();
    expect(screen.getByTestId('mobile-manual-name-input')).toBeTruthy();
    expect(screen.getByTestId('mobile-manual-address-input')).toBeTruthy();
    // Free-text product input is GONE — replaced by the catalog picker.
    expect(screen.queryByTestId('mobile-manual-product-input')).toBeNull();
    expect(screen.getByTestId('product-variant-picker')).toBeTruthy();
    expect(screen.getByTestId('product-prod-1')).toBeTruthy();
  });

  test('variant-bearing products force a variant choice before the line is picked', () => {
    render(<ManualOrderScreen />);

    fireEvent.press(screen.getByTestId('product-prod-2'));
    // No order line yet — the picker switched to the variant list.
    expect(screen.getByTestId('variant-var-1')).toBeTruthy();
    fireEvent.press(screen.getByTestId('variant-var-2'));
    const pickedText = String(screen.getByTestId('picked-product-line').props.children);
    expect(pickedText).toContain('Shirt');
    expect(pickedText).toContain('L');
  });

  test('validates required fields before submitting', () => {
    render(<ManualOrderScreen />);

    const submitBtn = screen.getByTestId('mobile-manual-order-submit-btn');
    fireEvent.press(submitBtn);

    expect(screen.getByTestId('mobile-manual-order-error')).toBeTruthy();
    expect(mockMutateCreate).not.toHaveBeenCalled();
  });

  test('submits a catalog-bound order line (product_id, never a name alone)', () => {
    render(<ManualOrderScreen />);

    fireEvent.changeText(screen.getByTestId('mobile-manual-phone-input'), '01712345678');
    fireEvent.changeText(screen.getByTestId('mobile-manual-name-input'), 'Shakil Ahmed');
    fireEvent.changeText(screen.getByTestId('mobile-manual-address-input'), 'Mirpur-10, Dhaka');
    fireEvent.press(screen.getByTestId('product-prod-1')); // no variants → picked directly

    const submitBtn = screen.getByTestId('mobile-manual-order-submit-btn');
    fireEvent.press(submitBtn);

    expect(mockMutateCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        customer_phone: '01712345678',
        customer_name: 'Shakil Ahmed',
        delivery_address: 'Mirpur-10, Dhaka',
        items: [
          expect.objectContaining({
            product_id: 'prod-1',
            name: 'Leather Wallet',
            quantity: 1,
          }),
        ],
        delivery_fee: 60,
        is_draft: false,
      }),
      expect.any(Object),
    );
    // Price was auto-filled from the catalog at pick time.
    const payload = mockMutateCreate.mock.calls[0][0];
    expect(payload.items[0].price).toBe(850);
  });
});
