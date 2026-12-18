import React, { useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { useProducts } from '@/hooks/useProducts';
import type { MobileProduct } from '@/api/mobile/schemas';
import { brandColors, fontFamily, neutral, radius, spacing } from '@/theme/tokens';

export interface PickedLine {
  product_id: string;
  product_name: string;
  variant_id: string | null;
  variant_label: string | null;
  price: number;
}

interface Props {
  onSelect: (line: PickedLine) => void;
  selected?: PickedLine | null;
}

/**
 * M08 ORD-11 (D3/MOB): catalog-backed line picker for manual orders.
 *
 * The old free-text "Product Name" field could never produce a valid order —
 * the API takes catalog product ids and, since ORD-01, REQUIRES a variant_id
 * whenever the product carries concrete variants. This picker searches the
 * shop's real catalog and exposes its variants, so what the merchant taps is
 * what the order records. Failed loads render an honest Unavailable state with
 * retry (never the empty-catalog message), and out-of-stock rows are inert —
 * the order API would reject them anyway.
 */
export function ProductVariantPicker({ onSelect, selected }: Props) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const [openFor, setOpenFor] = useState<MobileProduct | null>(null);

  const productsQuery = useProducts({ search: search || undefined, limit: 20 });
  const products = productsQuery.data?.products ?? [];

  type Variant = NonNullable<MobileProduct['variants']>[number];

  const commit = (product: MobileProduct, variant?: Variant) => {
    onSelect({
      product_id: product.id,
      product_name: product.name,
      variant_id: variant ? variant.id : null,
      variant_label: variant
        ? `${variant.option_name ?? ''}${variant.option_name ? ': ' : ''}${variant.option_value ?? ''}`
        : null,
      price: variant ? variant.price : product.price,
    });
    setOpenFor(null);
  };

  if (productsQuery.isError) {
    return (
      <View testID="picker-unavailable" style={styles.stateBox}>
        <Text style={styles.stateText}>{t('mobile.orders.manualOrder.picker.loadFailed')}</Text>
        <Pressable onPress={() => void productsQuery.refetch()} accessibilityRole="button" testID="picker-retry">
          <Text style={styles.linkText}>{t('mobile.orders.manualOrder.picker.retry')}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View testID="product-variant-picker">
      <TextInput
        value={search}
        onChangeText={setSearch}
        placeholder={t('mobile.orders.manualOrder.picker.searchPlaceholder')}
        placeholderTextColor={neutral.muted}
        style={styles.search}
        testID="product-search-input"
        accessibilityLabel={t('mobile.orders.manualOrder.picker.searchPlaceholder')}
      />
      {selected ? (
        <Text style={styles.selected} testID="picked-product-line">
          {selected.product_name}
          {selected.variant_label ? ` · ${selected.variant_label}` : ''}
        </Text>
      ) : null}

      {productsQuery.isLoading ? (
        <ActivityIndicator style={styles.spinner} color={brandColors.primary} testID="picker-loading" />
      ) : (
        <FlatList
          data={openFor ? openFor.variants ?? [] : products}
          keyboardShouldPersistTaps="handled"
          style={styles.list}
          keyExtractor={(item) => item.id}
          ListEmptyComponent={
            search && !openFor ? (
              <Text style={styles.empty}>{t('mobile.orders.manualOrder.picker.noMatch', { term: search })}</Text>
            ) : !search && !openFor ? (
              <Text style={styles.empty}>{t('mobile.orders.manualOrder.picker.emptyCatalog')}</Text>
            ) : null
          }
          renderItem={({ item }) => {
            if (openFor) {
              const variant = item as Variant;
              const soldOut = Number(variant.quantity) <= 0;
              return (
                <Pressable
                  onPress={() => !soldOut && commit(openFor, variant)}
                  disabled={soldOut}
                  style={[styles.row, soldOut && styles.rowDisabled]}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: soldOut }}
                  testID={`variant-${variant.id}`}
                >
                  <Text style={styles.rowTitle}>
                    {variant.option_name ? `${variant.option_name}: ` : ''}
                    {variant.option_value ?? variant.id}
                  </Text>
                  <Text style={styles.rowMeta}>
                    ৳{variant.price} · {soldOut
                      ? t('mobile.orders.manualOrder.picker.outOfStock')
                      : t('mobile.orders.manualOrder.picker.inStock', { count: variant.quantity })}
                  </Text>
                </Pressable>
              );
            }
            const product = item as MobileProduct;
            const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
            const soldOut = product.stock_status === 'out_of_stock';
            return (
              <Pressable
                onPress={() => !soldOut && (hasVariants ? setOpenFor(product) : commit(product))}
                disabled={soldOut}
                style={[styles.row, soldOut && styles.rowDisabled]}
                accessibilityRole="button"
                accessibilityState={{ disabled: soldOut }}
                testID={`product-${product.id}`}
              >
                <Text style={styles.rowTitle}>{product.name}</Text>
                <Text style={styles.rowMeta}>
                  ৳{product.price} · {soldOut
                    ? t('mobile.orders.manualOrder.picker.outOfStock')
                    : t('mobile.orders.manualOrder.picker.inStock', { count: product.quantity })}
                  {hasVariants && !soldOut ? ` · ${t('mobile.orders.manualOrder.picker.chooseVariant')}` : ''}
                </Text>
              </Pressable>
            );
          }}
        />
      )}
      {openFor ? (
        <Pressable onPress={() => setOpenFor(null)} style={styles.back} accessibilityRole="button" testID="picker-back">
          <Text style={styles.backText}>← {t('mobile.orders.manualOrder.picker.back')}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  search: {
    minHeight: 48,
    borderRadius: radius.default,
    borderWidth: 1,
    borderColor: neutral.border,
    paddingHorizontal: spacing.three,
    fontFamily: fontFamily.regular,
    color: brandColors.text,
    backgroundColor: neutral.surface,
  },
  selected: { marginTop: spacing.two, fontFamily: fontFamily.semiBold, color: brandColors.primary },
  spinner: { marginVertical: spacing.three },
  list: { maxHeight: 220, marginTop: spacing.two },
  row: {
    paddingVertical: spacing.two,
    paddingHorizontal: spacing.one,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: neutral.border,
  },
  rowDisabled: { opacity: 0.45 },
  rowTitle: { fontFamily: fontFamily.medium, color: brandColors.text },
  rowMeta: { fontFamily: fontFamily.regular, fontSize: 12, color: neutral.muted, marginTop: 2 },
  empty: { padding: spacing.three, color: neutral.muted, fontFamily: fontFamily.regular },
  stateBox: { paddingVertical: spacing.three },
  stateText: { color: neutral.muted, fontFamily: fontFamily.regular },
  linkText: { color: brandColors.primary, fontFamily: fontFamily.semiBold, marginTop: spacing.one },
  back: { paddingVertical: spacing.two },
  backText: { color: brandColors.primary, fontFamily: fontFamily.medium },
});
