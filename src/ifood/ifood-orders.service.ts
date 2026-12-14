import {
  BadRequestException,
  InternalServerErrorException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { CreateDeliveryDto } from '../delivery/dto';
import { UserEntity } from '../database/entities';
import {
  PaymentType,
  StatusDelivery,
  UserType,
} from '../shared/constants/enums.constants';
import { IfoodAuthService } from './ifood-auth.service';
import { isOfficialTestOrder } from './ifood-homologation-policy';
import { IfoodHttpService } from './ifood-http.service';

@Injectable()
export class IfoodOrdersService {
  private readonly logger = new Logger(IfoodOrdersService.name);

  constructor(
    private readonly ifoodAuthService: IfoodAuthService,
    private readonly ifoodHttpService: IfoodHttpService,
    private readonly configService: ConfigService,
    @InjectRepository(UserEntity)
    private readonly userRepository: MongoRepository<UserEntity>,
  ) {}

  private requestWithAuth(merchantId: string | null | undefined, endpoint: string, config: any, options: any = {}) {
    return this.ifoodHttpService.request(endpoint, config, { ...options,
      refreshAccessToken: () => this.ifoodAuthService.getAccessToken({merchantId, forceRefresh: true}) });
  }

  async getOrderDetails(orderId: string, merchantId?: string | null) {
    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });

    try {
      const response = await this.requestWithAuth(merchantId, 'order_details', {
        method: 'GET',
        url: `https://merchant-api.ifood.com.br/logistics/v1.0/orders/${orderId}`,
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });

      return response.data;
    } catch (error: any) {
      const status = error?.response?.status;
      const data = error?.response?.data;

      this.logger.error('Erro ao buscar detalhes do pedido no iFood', {
        status,
        data,
        orderId,
      });

      throw new InternalServerErrorException(
        'Não foi possível buscar os detalhes do pedido no iFood.',
      );
    }
  }

  /**
   * Consulta o estado do pedido na API de Pedidos do iFood.
   * Diferentemente de /logistics/v1.0/orders/{id}, esta rota expõe
   * o estado geral do pedido (ex.: CONCLUDED) quando disponível.
   * Operação exclusivamente de leitura.
   */
  async getOrderState(orderId: string, merchantId?: string | null) {
    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });

    try {
      const response = await this.requestWithAuth(merchantId, 'order_state', {
        method: 'GET',
        url: `https://merchant-api.ifood.com.br/order/v1.0/orders/${encodeURIComponent(orderId)}`,
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });
      return response.data;
    } catch (error: any) {
      // Preserva o erro HTTP original para diferenciar 401/403/404 de
      // uma resposta válida sem campo de status. Nunca registra o token.
      this.logger.warn(
        `Falha ao consultar estado iFood na API de pedidos. orderId=${orderId} merchantId=${merchantId || 'N/A'} httpStatus=${error?.response?.status || 'N/A'} motivo=${error?.message || 'N/A'}`,
      );
      throw error;
    }
  }

  async dispatchOrder(orderId: string, merchantId?: string | null) {
    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });

    try {
      await this.requestWithAuth(merchantId, 'order_dispatch', {
        method: 'POST',
        url: `https://merchant-api.ifood.com.br/order/v1.0/orders/${orderId}/dispatch`,
        data: {},
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      });

      this.logger.log(
        `Dispatch do pedido enviado ao iFood com sucesso. OrderId: ${orderId}`,
      );

      return {
        success: true,
        orderId,
        message: 'Dispatch do pedido enviado ao iFood com sucesso.',
      };
    } catch (error: any) {
      const status = error?.response?.status;
      const data = error?.response?.data;

      this.logger.error('Erro ao enviar dispatch do pedido ao iFood', {
        status,
        data,
        orderId,
      });

      throw new InternalServerErrorException(
        'Não foi possível enviar o dispatch do pedido ao iFood.',
      );
    }
  }

  async assignDriver(
    orderId: string,
    motoboy: Partial<UserEntity>,
    merchantId?: string | null,
  ) {
    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });

    try {
      const response = await this.requestWithAuth(merchantId, 'logistics_assign_driver', {
        method: 'POST',
        url: `https://merchant-api.ifood.com.br/logistics/v1.0/orders/${orderId}/assignDriver`,
        data: {
          workerName: motoboy?.name || 'Motoboy Rappidex',
          workerPhone: this.normalizePhone(motoboy?.phone || ''),
          workerVehicleType: 'MOTORCYCLE',
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      });

      this.logger.log(
        `Entregador vinculado ao pedido no iFood. OrderId: ${orderId}`,
      );

      return { success: true, orderId, httpStatus: response.status };
    } catch (error: any) {
      const status = error?.response?.status;
      const data = error?.response?.data;

      this.logger.error('Erro ao vincular entregador no iFood', {
        status,
        data,
        orderId,
        motoboyId: motoboy?.id,
      });

      throw Object.assign(new InternalServerErrorException('Não foi possível vincular o entregador ao pedido no iFood.'), { ifoodHttpStatus: status });
    }
  }

  async notifyGoingToOrigin(orderId: string, merchantId?: string | null) {
    return this.postLogisticsWithoutBody(
      orderId,
      'goingToOrigin',
      'deslocamento para coleta',
      merchantId,
    );
  }

  async notifyArrivedAtOrigin(orderId: string, merchantId?: string | null) {
    return this.postLogisticsWithoutBody(
      orderId,
      'arrivedAtOrigin',
      'chegada na origem',
      merchantId,
    );
  }

  async dispatchLogisticsOrder(orderId: string, merchantId?: string | null) {
    return this.postLogisticsWithoutBody(
      orderId,
      'dispatch',
      'saída para entrega',
      merchantId,
    );
  }

  async notifyArrivedAtDestination(
    orderId: string,
    merchantId?: string | null,
  ) {
    return this.postLogisticsWithoutBody(
      orderId,
      'arrivedAtDestination',
      'chegada no destino',
      merchantId,
    );
  }

  async verifyDeliveryCode(
    orderId: string,
    code: string,
    merchantId?: string | null,
  ) {
    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });
    const normalizedCode = String(code || '').trim();

    if (!/^\d+$/.test(normalizedCode)) {
      throw new BadRequestException('Informe o código de entrega do iFood.');
    }

    try {
      const response = await this.requestWithAuth(merchantId, 
        'logistics_verify_delivery_code',
        {
          method: 'POST',
          url: `https://merchant-api.ifood.com.br/logistics/v1.0/orders/${orderId}/verifyDeliveryCode`,
          data: {
            code: normalizedCode,
          },
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
        },
      );

      this.logger.log(
        `Código de entrega verificado no iFood. OrderId: ${orderId}`,
      );

      return { ...(response.data || {}), httpStatus: response.status };
    } catch (error: any) {
      const status = error?.response?.status;
      const data = error?.response?.data;
      const description = String(data?.description || data?.message || data?.error?.message || '');
      const alreadyVerified = /already (?:been )?(?:verified|validated)|j[aá] (?:foi )?(?:validado|verificado)/i.test(description);

      this.logger.error('Erro ao validar código de entrega no iFood', {
        status,
        orderId,
      });

      if (alreadyVerified && [400,409,422].includes(status)) throw Object.assign(new InternalServerErrorException('Código já verificado no iFood; aguardando conciliação.'),{ifoodHttpStatus:status,ifoodAlreadyVerified:true});
      if (
        [400, 422].includes(status) && /invalid|incorrect|does not match|incorret|inv[aá]lid/i.test(description)
      ) {
        throw new BadRequestException('Código de entrega do iFood inválido.');
      }

      throw Object.assign(new InternalServerErrorException('Não foi possível validar o código de entrega no iFood.'), { ifoodHttpStatus: status });
    }
  }

  async getCancellationReasons(orderId: string, merchantId?: string | null) {
    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });

    try {
      const response = await this.requestWithAuth(merchantId, 
        'order_cancellation_reasons',
        {
          method: 'GET',
          url: `https://merchant-api.ifood.com.br/order/v1.0/orders/${orderId}/cancellationReasons`,
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          validateStatus: (status) => status === 200 || status === 204,
        },
      );

      if (response.status === 204) {
        this.logger.warn(
          `Pedido ${orderId} sem políticas de cancelamento ativas no iFood.`,
        );
        return [];
      }

      return Array.isArray(response.data) ? response.data : [];
    } catch (error: any) {
      const status = error?.response?.status;
      const data = error?.response?.data;

      this.logger.error('Erro ao consultar motivos de cancelamento no iFood', {
        status,
        data,
        orderId,
      });

      if (this.isOrderInTerminalState(status, data)) {
        this.logger.warn(
          `Pedido ${orderId} já está em estado terminal no iFood; ignorando consulta de motivos de cancelamento.`,
        );

        return [];
      }

      throw new InternalServerErrorException(
        'Não foi possível consultar os motivos de cancelamento no iFood.',
      );
    }
  }

  async requestCancellation(
    orderId: string,
    reason = 'Cancelado no Rappidex.',
    merchantId?: string | null,
  ) {
    const reasons = await this.getCancellationReasons(orderId, merchantId);

    if (!Array.isArray(reasons) || reasons.length === 0) {
      return {
        success: false,
        accepted: false,
        orderId,
        message: 'Pedido sem políticas de cancelamento ativas no iFood.',
      };
    }

    const preferredCode = this.configService.get<string>(
      'IFOOD_DEFAULT_CANCELLATION_CODE',
    );

    const selectedReason = this.pickCancellationReason(reasons, preferredCode);

    if (!selectedReason) {
      return {
        success: false,
        accepted: false,
        orderId,
        message: 'Nenhum motivo de cancelamento válido foi encontrado.',
      };
    }

    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });

    try {
      await this.requestWithAuth(merchantId, 'order_request_cancellation', {
        method: 'POST',
        url: `https://merchant-api.ifood.com.br/order/v1.0/orders/${orderId}/requestCancellation`,
        data: {
          reason,
          cancellationCode: selectedReason.rawCode,
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      });

      this.logger.warn(
        `Solicitação de cancelamento enviada ao iFood. OrderId: ${orderId}. Código: ${selectedReason.code}`,
      );

      return {
        success: true,
        accepted: true,
        orderId,
        cancellationCode: selectedReason.code,
        message: 'Solicitação de cancelamento enviada ao iFood.',
      };
    } catch (error: any) {
      const status = error?.response?.status;
      const data = error?.response?.data;
      const responseCode = data?.code || data?.error?.code || '';
      const responseMessage = data?.message || data?.error?.message || '';

      this.logger.error('Erro ao solicitar cancelamento do pedido no iFood', {
        status,
        data,
        orderId,
      });

      if (status === 400 && (responseCode === 'OrderHasACancellationInProgress' || String(responseMessage).toLowerCase().includes('already cancelled'))) {
        return {success:false,accepted:true,orderId,message:'Cancelamento em conciliação com o iFood.'};
      }
      if ([400,401,403,412,422,429].includes(status)) return {success:false,accepted:false,orderId,message:responseMessage || responseCode || 'Cancelamento não aceito pelo iFood.'};
      throw Object.assign(new InternalServerErrorException('Não foi possível solicitar o cancelamento do pedido ao iFood.'),{ifoodHttpStatus:status});
    }
  }

  private isOrderInTerminalState(status: number | undefined, data: any) {
    if (![400, 404, 409, 410, 422].includes(Number(status))) {
      return false;
    }

    const payload = JSON.stringify(data || '').toLowerCase();

    return (
      payload.includes('cancel') ||
      payload.includes('canceled') ||
      payload.includes('cancelled') ||
      payload.includes('already') ||
      payload.includes('finaliz') ||
      payload.includes('finished') ||
      payload.includes('conclu')
    );
  }

  private pickCancellationReason(reasons: any[], preferredCode?: string) {
    const normalizedReasons = reasons
      .map((item) => {
        const rawCode = item?.code ?? item?.cancelCodeId ?? item?.id ?? null;

        if (!rawCode) {
          return null;
        }

        return {
          rawCode,
          code: String(rawCode),
          description: item?.description ?? item?.reason ?? '',
        };
      })
      .filter(Boolean) as Array<{
      rawCode: string | number;
      code: string;
      description: string;
    }>;

    if (normalizedReasons.length === 0) {
      return null;
    }

    const defaultCode = String(preferredCode || '').trim();

    if (defaultCode) {
      const foundPreferred = normalizedReasons.find(
        (item) => item.code === defaultCode,
      );

      if (foundPreferred) {
        return foundPreferred;
      }
    }

    const found504 = normalizedReasons.find((item) => item.code === '504');

    if (found504) {
      return found504;
    }

    return normalizedReasons[0];
  }

  async analyzeOrder(orderId: string, merchantId?: string | null) {
    const order = await this.getOrderDetails(orderId, merchantId);

    const orderType = order?.orderType ?? null;
    const deliveredBy = order?.delivery?.deliveredBy ?? null;
    const orderStatus =
      order?.orderStatus ?? order?.status ?? order?.metadata?.status ?? null;

    const isDelivery = orderType === 'DELIVERY';
    const isMerchantDelivery = deliveredBy === 'MERCHANT';
    const normalizedStatus = String(orderStatus || '')
      .trim()
      .toUpperCase();
    const terminalStatuses = new Set(['CONCLUDED', 'CANCELLED']);
    const isTerminalStatus = terminalStatuses.has(normalizedStatus);

    return {
      success: true,
      orderId,
      summary: {
        displayId: order?.displayId ?? null,
        orderType,
        deliveredBy,
        orderStatus,
        isTerminalStatus,
        merchantId: order?.merchant?.id ?? null,
        merchantName: order?.merchant?.name ?? null,
        customerName: order?.customer?.name ?? null,
        customerPhone: order?.customer?.phone?.number ?? null,
      },
      canCreateRappidexDelivery:
        isDelivery && isMerchantDelivery && !isTerminalStatus,
      reason: isTerminalStatus
        ? `Pedido já está finalizado no iFood com status ${normalizedStatus}.`
        : isDelivery && isMerchantDelivery
          ? 'Pedido apto para virar entrega no Rappidex.'
          : 'Pedido não está apto para virar entrega no Rappidex.',
    };
  }

  async buildDeliveryPreview(orderId: string, merchantId?: string | null) {
    const deliveryData = await this.buildCreateDeliveryDto(orderId, merchantId);

    return {
      success: true,
      orderId,
      deliveryPreview: {
        clientName: deliveryData.clientName,
        clientPhone: deliveryData.clientPhone,
        value: deliveryData.value,
        payment: deliveryData.payment,
        observation: deliveryData.observation,
        status: deliveryData.status,
        establishmentId: deliveryData.establishmentId,
        source: 'IFOOD',
      },
    };
  }

  resolveOrderLocator(order: any): { value: string; source: string | null } {
    const blockedOrderNumbers = new Set(
      [order?.displayId, order?.orderNumber, order?.orderCode, order?.id]
        .map((value) => String(value ?? '').trim())
        .filter(Boolean),
    );

    const candidates = [
      { source: 'localizer', value: order?.localizer },
      { source: 'locator', value: order?.locator },
      { source: 'orderLocalizer', value: order?.orderLocalizer },
      { source: 'displayLocalizer', value: order?.displayLocalizer },
      { source: 'deliveryCode', value: order?.deliveryCode },
      { source: 'verificationCode', value: order?.verificationCode },
      { source: 'shortCode', value: order?.shortCode },
      { source: 'trackingCode', value: order?.trackingCode },
      { source: 'metadata.localizer', value: order?.metadata?.localizer },
      { source: 'order.localizer', value: order?.order?.localizer },
      { source: 'customer.localizer', value: order?.customer?.localizer },
      {
        source: 'customer.phone.localizer',
        value: order?.customer?.phone?.localizer,
      },
      { source: 'delivery.localizer', value: order?.delivery?.localizer },
    ];

    const found = candidates
      .map((candidate) => ({
        ...candidate,
        value: String(candidate.value ?? '').trim(),
      }))
      .find(
        (candidate) =>
          candidate.value.length > 0 &&
          !blockedOrderNumbers.has(candidate.value),
      );

    return { value: found?.value || '', source: found?.source || null };
  }

  async buildCreateDeliveryDto(
    orderId: string,
    merchantId?: string | null,
  ): Promise<CreateDeliveryDto> {
    const order = await this.getOrderDetails(orderId, merchantId);
    if (order?.id !== orderId || !order?.merchant?.id || (merchantId && order.merchant.id !== merchantId) ||
        order.orderType !== 'DELIVERY' || order.delivery?.deliveredBy !== 'MERCHANT')
      throw new BadRequestException('Pedido não elegível para logística própria Rappidex.');
    if (['CONCLUDED','CANCELLED','CANCELED'].includes(String(order.orderStatus ?? order.status ?? order.metadata?.status ?? '').toUpperCase()))
      throw new BadRequestException('Pedido iFood encerrado.');
    if (isOfficialTestOrder(order)) throw new BadRequestException('Pedido de homologação não gera corrida no Rappidex.');
    const establishmentId = await this.resolveTargetShopkeeperId(
      order?.merchant?.id,
    );
    const shouldSkipPreparationTime =
      await this.shouldSendIfoodOrderDirectlyToPending(establishmentId);

    const customerName = order?.customer?.name ?? 'Cliente iFood';
    const customerPhone = this.normalizePhone(
      order?.customer?.phone?.number ?? '',
    );
    const displayId = order?.displayId ?? orderId;
    const orderLocatorResult = this.resolveOrderLocator(order);
    const orderLocator = orderLocatorResult.value;
    const localizer = orderLocator || null;

    const totalValue =
      order?.total?.orderAmount ??
      order?.total?.subTotal ??
      order?.payments?.prepaid ??
      0;

    const fullAddressData = this.buildIfoodFullAddress(order);
    const deliveryLocationLink =
      fullAddressData.addressMapsUrl ||
      this.buildIfoodDeliveryLocationLink(order);

    this.logger.log(
      `ifood_address_import orderId=${orderId} displayId=${displayId} complete=${Boolean(fullAddressData.fullAddress && fullAddressData.clientAddress)}`,
    );

    const observation = [
      `Pedido iFood #${displayId}`,
      fullAddressData.fullAddress
        ? `Endereço: ${fullAddressData.fullAddress}`
        : null,
      deliveryLocationLink ? `Localização: ${deliveryLocationLink}` : null,
      localizer ? `Localizador: ${localizer}` : null,
      order?.delivery?.observations
        ? `Obs entrega: ${order.delivery.observations}`
        : null,
      order?.takeout?.pickupCode
        ? `Código retirada: ${order.takeout.pickupCode}`
        : null,
    ]
      .filter(Boolean)
      .join(' | ');

    return {
      clientName: customerName,
      clientPhone: customerPhone,
      clientLocation: deliveryLocationLink ?? undefined,
      clientAddress: fullAddressData.clientAddress ?? undefined,
      addressComplement: fullAddressData.addressComplement ?? undefined,
      addressReference: fullAddressData.addressReference ?? undefined,
      addressNeighborhood: fullAddressData.addressNeighborhood ?? undefined,
      addressCity: fullAddressData.addressCity ?? undefined,
      addressState: fullAddressData.addressState ?? undefined,
      addressZipCode: fullAddressData.addressZipCode ?? undefined,
      addressLatitude: fullAddressData.addressLatitude ?? undefined,
      addressLongitude: fullAddressData.addressLongitude ?? undefined,
      addressMapsUrl: fullAddressData.addressMapsUrl ?? undefined,
      status: shouldSkipPreparationTime
        ? StatusDelivery.PENDING
        : StatusDelivery.AWAITING_RELEASE,
      establishmentId,
      value: String(totalValue),
      payment: this.resolvePaymentType(order),
      soda: 'NÃO',
      observation,
      orderLocator,
    };
  }

  private async shouldSendIfoodOrderDirectlyToPending(
    shopkeeperId?: string | null,
  ): Promise<boolean> {
    const normalizedShopkeeperId = String(shopkeeperId || '').trim();

    if (!normalizedShopkeeperId) {
      return false;
    }

    const shopkeeper = await this.userRepository.findOne({
      where: {
        id: normalizedShopkeeperId,
        isActive: true,
      } as any,
    });

    return Boolean(
      shopkeeper?.useIfoodIntegration &&
      shopkeeper?.ifoodWithoutPreparationTime,
    );
  }

  private buildIfoodFullAddress(order: any) {
    const addr = order?.delivery?.deliveryAddress || {};

    const streetLine =
      addr.formattedAddress ||
      [addr.streetName, addr.streetNumber].filter(Boolean).join(', ');

    const cityLine = [addr.city, addr.state].filter(Boolean).join('/');

    const lines = [
      streetLine,
      addr.neighborhood ? `Bairro: ${addr.neighborhood}` : null,
      cityLine || null,
      addr.complement ? `Complemento: ${addr.complement}` : null,
      addr.reference ? `Referência: ${addr.reference}` : null,
      addr.postalCode ? `CEP: ${addr.postalCode}` : null,
    ].filter(Boolean);

    const latitude = Number(addr?.coordinates?.latitude);
    const longitude = Number(addr?.coordinates?.longitude);
    const hasCoordinates =
      Number.isFinite(latitude) && Number.isFinite(longitude);

    const mapsUrl = hasCoordinates
      ? `https://www.google.com/maps?q=${latitude},${longitude}`
      : this.buildGoogleMapsLinkByAddress(streetLine || cityLine || null);

    return {
      clientAddress: lines.join(', ') || streetLine || null,
      addressComplement: addr?.complement || null,
      addressReference: addr?.reference || null,
      addressNeighborhood: addr?.neighborhood || null,
      addressCity: addr?.city || null,
      addressState: addr?.state || null,
      addressZipCode: addr?.postalCode || null,
      addressLatitude: hasCoordinates ? latitude : null,
      addressLongitude: hasCoordinates ? longitude : null,
      addressMapsUrl: mapsUrl,
      fullAddress: lines.join(' | '),
    };
  }

  private buildGoogleMapsLinkByAddress(address?: string | null): string | null {
    const normalizedAddress = String(address || '').trim();

    if (!normalizedAddress) {
      return null;
    }

    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(normalizedAddress)}`;
  }

  private buildIfoodDeliveryLocationLink(order: any): string | null {
    const latitude = Number(
      order?.delivery?.deliveryAddress?.coordinates?.latitude,
    );
    const longitude = Number(
      order?.delivery?.deliveryAddress?.coordinates?.longitude,
    );

    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      return `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`;
    }

    const deliveryAddress = [
      order?.delivery?.deliveryAddress?.streetName,
      order?.delivery?.deliveryAddress?.streetNumber,
      order?.delivery?.deliveryAddress?.neighborhood,
      order?.delivery?.deliveryAddress?.city,
    ]
      .filter(Boolean)
      .join(', ');

    return this.buildGoogleMapsLinkByAddress(deliveryAddress);
  }

  async resolveTargetShopkeeperId(
    merchantId?: string | null,
  ): Promise<string | null> {
    const normalizedMerchantId = String(merchantId || '').trim();
    const merchantMap = this.getMerchantShopkeeperMap();

    if (normalizedMerchantId && merchantMap[normalizedMerchantId]) {
      const mapped = await this.userRepository.findOneBy({ id: merchantMap[normalizedMerchantId] });
      if (mapped?.isActive && mapped.useIfoodIntegration && !mapped.ifoodMerchants?.some(m => m.merchantId === normalizedMerchantId && m.enabled === false) && [UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN].includes(mapped.type)) return mapped.id;
      return null;
    }

    if (normalizedMerchantId) {
      const merchantFilter = {
          useIfoodIntegration: true,
          type: { $in: [UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN] },
          ifoodMerchants: { $not: { $elemMatch: { merchantId: normalizedMerchantId, enabled: false } } },
          $or: [
            { ifoodMerchantId: normalizedMerchantId },
            {
              ifoodMerchants: {
                $elemMatch: {
                  merchantId: normalizedMerchantId,
                  enabled: { $ne: false },
                },
              },
            },
          ],
          isActive: true,
        };
      const mappedUser = await this.userRepository.findOne({
        where: merchantFilter as any,
        order: {
          updatedAt: 'DESC',
        },
      });

      if (mappedUser?.id) {
        const conflicting = await this.userRepository.findOne({where:{...merchantFilter,id:{$ne:mappedUser.id}} as any});
        if (conflicting?.id && conflicting.id !== mappedUser.id) {
          this.logger.error(`Merchant iFood com mais de uma empresa ativa: ${normalizedMerchantId}. Importação bloqueada para conciliação.`);
          return null;
        }
        return mappedUser.id;
      }
    }

    if (String(this.configService.get('NODE_ENV')).toLowerCase() === 'production') return null;
    return this.configService.get<string>('IFOOD_TARGET_SHOPKEEPER_ID') ?? null;
  }


  // The existing resolver returns null both for no link and ambiguous mappings.
  // Distinguish those cases before authorizing Menu Flow to take responsibility.
  async merchantRouting(merchantId:string):Promise<{state:'ENABLED'|'NOT_LINKED'|'DISABLED'|'UNKNOWN';shopkeeperId?:string}> {
    const map=this.getMerchantShopkeeperMap();
    const raw=this.configService.get<string>('IFOOD_MERCHANT_SHOPKEEPER_MAP');
    if(raw&&Object.keys(map).length===0){
      try {const x=JSON.parse(raw);if(!x||Array.isArray(x)||typeof x!=='object')return {state:'UNKNOWN'};}
      catch{return {state:'UNKNOWN'};}
    }
    const type={$in:[UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN]};
    const rows=await this.userRepository.find({where:{type,$or:[
      {ifoodMerchantId:merchantId},{ifoodMerchants:{$elemMatch:{merchantId}}}
    ]} as any,take:100});
    if(map[merchantId]){
      const mapped=await this.userRepository.findOneBy({id:map[merchantId]});
      if(!mapped||![UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN].includes(mapped.type))return {state:'UNKNOWN'};
      if(!rows.some(u=>u.id===mapped.id))rows.push(mapped);
    }
    if(rows.length>=100)return {state:'UNKNOWN'};
    const enabled=rows.filter(u=>u.useIfoodIntegration===true&&
      !u.ifoodMerchants?.some(x=>x.merchantId===merchantId&&x.enabled===false));
    if(enabled.length>1)return {state:'UNKNOWN'};
    if(enabled.length===1){
      const u=enabled[0];
      if(!u.isActive||u.blocked||!u.cityId||(map[merchantId]&&map[merchantId]!==u.id))return {state:'UNKNOWN'};
      if(await this.resolveTargetShopkeeperId(merchantId)!==u.id)return {state:'UNKNOWN'};
      return {state:'ENABLED',shopkeeperId:u.id};
    }
    // Non-production test fallback is not proof of an absent merchant.
    if(String(this.configService.get('NODE_ENV')).toLowerCase()!=='production'&&
      this.configService.get<string>('IFOOD_TARGET_SHOPKEEPER_ID'))return {state:'UNKNOWN'};
    return {state:rows.length?'DISABLED':'NOT_LINKED'};
  }

  private getMerchantShopkeeperMap(): Record<string, string> {
    const rawMap = this.configService.get<string>(
      'IFOOD_MERCHANT_SHOPKEEPER_MAP',
    );

    if (!rawMap) {
      return {};
    }

    try {
      const parsed = JSON.parse(rawMap);

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.logger.warn(
          'IFOOD_MERCHANT_SHOPKEEPER_MAP inválido: use um objeto JSON no formato {"merchantId":"shopkeeperId"}.',
        );
        return {};
      }

      return Object.entries(parsed).reduce(
        (acc, [merchantId, shopkeeperId]) => {
          const normalizedMerchantId = String(merchantId || '').trim();
          const normalizedShopkeeperId = String(shopkeeperId || '').trim();

          if (normalizedMerchantId && normalizedShopkeeperId) {
            acc[normalizedMerchantId] = normalizedShopkeeperId;
          }

          return acc;
        },
        {} as Record<string, string>,
      );
    } catch (error) {
      this.logger.warn(
        'IFOOD_MERCHANT_SHOPKEEPER_MAP inválido: não foi possível fazer parse do JSON.',
      );
      return {};
    }
  }

  private async postLogisticsWithoutBody(
    orderId: string,
    endpoint: string,
    actionLabel: string,
    merchantId?: string | null,
  ) {
    const accessToken = await this.ifoodAuthService.getAccessToken({
      merchantId,
    });

    try {
      const response = await this.requestWithAuth(merchantId, `logistics_${endpoint}`, {
        method: 'POST',
        url: `https://merchant-api.ifood.com.br/logistics/v1.0/orders/${orderId}/${endpoint}`,
        data: {},
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      });

      this.logger.log(
        `${actionLabel} enviada ao iFood com sucesso. OrderId: ${orderId}`,
      );

      return { success: true, orderId, httpStatus: response.status };
    } catch (error: any) {
      const status = error?.response?.status;
      const data = error?.response?.data;

      this.logger.error(`Erro ao enviar ${actionLabel} ao iFood`, {
        status,
        data,
        orderId,
      });

      throw Object.assign(new InternalServerErrorException(`Não foi possível enviar ${actionLabel} ao iFood.`), { ifoodHttpStatus: status });
    }
  }

  private normalizePhone(phone: string): string {
    return String(phone || '').replace(/\D/g, '');
  }

  private resolvePaymentType(order: any): PaymentType {
    const raw = JSON.stringify(order?.payments ?? order ?? {}).toUpperCase();

    if (raw.includes('PIX')) {
      return PaymentType.PIX;
    }

    if (
      raw.includes('CREDIT') ||
      raw.includes('DEBIT') ||
      raw.includes('CARD') ||
      raw.includes('CARTAO') ||
      raw.includes('CARTÃO')
    ) {
      return PaymentType.CARTAO;
    }

    if (
      raw.includes('CASH') ||
      raw.includes('DINHEIRO') ||
      raw.includes('MONEY')
    ) {
      return PaymentType.DINHEIRO;
    }

    return PaymentType.PAGO;
  }
}
