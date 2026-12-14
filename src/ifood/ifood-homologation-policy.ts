// Only explicit configuration or the official order details identify a test.
// Never infer from product names, customer data or an untrusted event.
export function isHomologationMerchant(merchantId?: string | null) {
  const id = String(merchantId || '').trim().toLowerCase();
  return !!id && String(process.env.IFOOD_HOMOLOGATION_MERCHANT_IDS || '')
    .split(',').some(value => value.trim().toLowerCase() === id);
}

export function isOfficialTestOrder(order: any) {
  return order?.test === true || order?.isTest === true || isHomologationMerchant(order?.merchant?.id);
}
