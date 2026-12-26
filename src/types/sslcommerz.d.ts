declare module "sslcommerz-lts" {
  export default class SSLCommerzPayment {
    constructor(storeId: string, storePassword: string, isLive: boolean);
    init(data: Record<string, unknown>): Promise<{ GatewayPageURL?: string; [key: string]: unknown }>;
    validate(data: { val_id: string }): Promise<{ status?: string; tran_id?: string; amount?: string; currency_type?: string; [key: string]: unknown }>;
  }
}
