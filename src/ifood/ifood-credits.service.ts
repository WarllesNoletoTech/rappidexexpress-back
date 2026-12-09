import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { addHours } from 'date-fns';
import { v4 as uuid } from 'uuid';
import { createHash } from 'crypto';
import { ObjectId } from 'mongodb';
import { MongoRepository } from 'typeorm';
import {
  IfoodCreditHistoryEntity,
  UserEntity,
} from '../database/entities';
import { UserType } from '../shared/constants/enums.constants';
import { UserRequest } from '../shared/interfaces';

@Injectable()
export class IfoodCreditsService implements OnModuleInit {
  private readonly logger = new Logger(IfoodCreditsService.name);

  constructor(
    @InjectRepository(UserEntity)
    private readonly userRepository: MongoRepository<UserEntity>,
    @InjectRepository(IfoodCreditHistoryEntity)
    private readonly creditHistoryRepository: MongoRepository<IfoodCreditHistoryEntity>,
  ) {}

  async onModuleInit() {
    try {
      await this.creditHistoryRepository.createCollectionIndex(
        { companyId: 1, operationType: 1, orderId: 1 },
        {},
      );
      this.logger.log(
        'Índice MongoDB garantido em ifood_credit_history: companyId/operationType/orderId',
      );
    } catch (error: any) {
      this.logger.warn(
        `Não foi possível garantir o índice de histórico de créditos iFood: ${error?.message || error}`,
      );
    }
  }

  private async findCompanyOrFail(companyId: string) {
    const company = await this.userRepository.findOneBy({ id: companyId });

    if (!company) {
      throw new NotFoundException('Empresa não encontrada.');
    }

    if (
      company.type !== UserType.SHOPKEEPER &&
      company.type !== UserType.SHOPKEEPERADMIN
    ) {
      throw new BadRequestException('O usuário informado não é uma empresa.');
    }

    return company;
  }

  private ensureCanManageCredits(requestUser: UserRequest) {
    if (
      requestUser.type !== UserType.ADMIN &&
      requestUser.type !== UserType.SUPERADMIN
    ) {
      throw new ForbiddenException(
        'Apenas admin ou super admin podem gerenciar créditos iFood.',
      );
    }
  }

  private ensureCompanyAccess(requestUser: UserRequest, company: UserEntity) {
    if (
      requestUser.type === UserType.ADMIN &&
      requestUser.cityId !== company.cityId
    ) {
      throw new ForbiddenException(
        'Você não tem permissão para gerenciar empresas de outra cidade.',
      );
    }
  }

  private async registerHistory(data: {
    companyId: string;
    operationType: 'ADD' | 'REMOVE' | 'CONSUME' | 'REFUND';
    amount: number;
    releasedAfterOperation: number;
    usedAfterOperation: number;
    availableAfterOperation: number;
    performedBy?: string;
    orderId?: string;
    reason?: string;
  }) {
    await this.creditHistoryRepository.save({
      ...data,
      id: uuid(),
      createdAt: addHours(new Date(), -3),
    });
  }

  async addCredits(
    companyId: string,
    amount: number,
    requestUser: UserRequest,
    reason?: string,
  ) {
    this.ensureCanManageCredits(requestUser);
    const company = await this.findCompanyOrFail(companyId);
    this.ensureCompanyAccess(requestUser, company);

    const updated = await this.userRepository.findOneAndUpdate(
      { id: companyId },
      {
        $inc: {
          ifoodOrdersReleased: amount,
          ifoodOrdersAvailable: amount,
        },
        $set: { updatedAt: addHours(new Date(), -3) },
      },
      { returnDocument: 'after' },
    );

    if (!updated.value) {
      throw new BadRequestException('Não foi possível adicionar créditos.');
    }

    await this.registerHistory({
      companyId,
      operationType: 'ADD',
      amount,
      releasedAfterOperation: updated.value.ifoodOrdersReleased || 0,
      usedAfterOperation: updated.value.ifoodOrdersUsed || 0,
      availableAfterOperation: updated.value.ifoodOrdersAvailable || 0,
      performedBy: requestUser.id,
      reason,
    });

    return this.buildSummary(updated.value);
  }

  async removeCredits(
    companyId: string,
    amount: number,
    requestUser: UserRequest,
    reason?: string,
  ) {
    this.ensureCanManageCredits(requestUser);
    const company = await this.findCompanyOrFail(companyId);
    this.ensureCompanyAccess(requestUser, company);

    const updated = await this.userRepository.findOneAndUpdate(
      {
        id: companyId,
        ifoodOrdersAvailable: { $gte: amount },
        ifoodOrdersReleased: { $gte: amount },
      },
      {
        $inc: {
          ifoodOrdersReleased: -amount,
          ifoodOrdersAvailable: -amount,
        },
        $set: { updatedAt: addHours(new Date(), -3) },
      },
      { returnDocument: 'after' },
    );

    if (!updated.value) {
      throw new BadRequestException(
        'Saldo insuficiente para remoção de créditos.',
      );
    }

    await this.registerHistory({
      companyId,
      operationType: 'REMOVE',
      amount,
      releasedAfterOperation: updated.value.ifoodOrdersReleased || 0,
      usedAfterOperation: updated.value.ifoodOrdersUsed || 0,
      availableAfterOperation: updated.value.ifoodOrdersAvailable || 0,
      performedBy: requestUser.id,
      reason,
    });

    return this.buildSummary(updated.value);
  }

  // The marker and balance change are atomic in the same company document.
  // Legacy history is checked before applying any new operation.
  private async ensureOrderCreditHistory(company: UserEntity, orderId: string, operationType: 'CONSUME' | 'REFUND', reason?: string) {
    const companyId = company.id;
    if (await this.creditHistoryRepository.findOne({ where: { companyId, orderId, operationType } })) return;
    const id = createHash('sha256').update(JSON.stringify([companyId, orderId, operationType])).digest('hex');
    try {
      await this.creditHistoryRepository.updateOne({ _id: new ObjectId(id.slice(0, 24)) } as any,
        { $setOnInsert: { id, companyId, orderId, operationType, amount: 1,
          releasedAfterOperation: company.ifoodOrdersReleased || 0,
          usedAfterOperation: company.ifoodOrdersUsed || 0,
          availableAfterOperation: company.ifoodOrdersAvailable || 0,
          reason, createdAt: addHours(new Date(), -3) } } as any, { upsert: true });
    } catch (error: any) {
      if (error?.code !== 11000 || !await this.creditHistoryRepository.findOne({ where: { companyId, orderId, operationType } })) throw error;
    }
  }

  async consumeCreditForOrder(companyId: string, orderId: string) {
    if (!orderId) throw new BadRequestException('Identificador do pedido obrigatório.');
    const company = await this.findCompanyOrFail(companyId);
    const legacyRefund = await this.creditHistoryRepository.findOne({where:{companyId, orderId, operationType:'REFUND'}});
    if (legacyRefund || company.ifoodCreditRefundedOrderIds?.includes(orderId)) throw new BadRequestException('Crédito deste pedido já estornado.');
    const legacyConsume = await this.creditHistoryRepository.findOne({where:{companyId, orderId, operationType:'CONSUME'}});
    if (legacyConsume) return company;
    const updated = await this.userRepository.findOneAndUpdate({ id: companyId,
      ifoodOrdersAvailable: { $gte: 1 }, ifoodCreditConsumedOrderIds: { $ne: orderId }, ifoodCreditRefundedOrderIds: { $ne: orderId } } as any,
      { $inc: { ifoodOrdersAvailable: -1, ifoodOrdersUsed: 1 }, $addToSet: { ifoodCreditConsumedOrderIds: orderId },
        $set: { updatedAt: addHours(new Date(), -3) } } as any, { returnDocument: 'after' });
    const result = updated.value || await this.findCompanyOrFail(companyId);
    if (result.ifoodCreditRefundedOrderIds?.includes(orderId)) throw new BadRequestException('Crédito deste pedido já estornado.');
    if (!result.ifoodCreditConsumedOrderIds?.includes(orderId)) throw new ForbiddenException('Sem créditos disponíveis para criar novos pedidos.');
    await this.ensureOrderCreditHistory(result, orderId, 'CONSUME');
    return result;
  }

  async refundCreditForOrder(companyId: string, orderId: string, reason?: string) {
    if (!orderId) throw new BadRequestException('Identificador do pedido obrigatório.');
    const company = await this.findCompanyOrFail(companyId);
    const legacyRefund = await this.creditHistoryRepository.findOne({where:{companyId, orderId, operationType:'REFUND'}});
    if (legacyRefund) return company;
    const legacyConsume = await this.creditHistoryRepository.findOne({where:{companyId, orderId, operationType:'CONSUME'}});
    if (!legacyConsume && !company.ifoodCreditConsumedOrderIds?.includes(orderId)) return company;
    // Repair the consume audit if the process crashed after changing the balance.
    if (!legacyConsume) await this.ensureOrderCreditHistory(company, orderId, 'CONSUME');
    const updated = await this.userRepository.findOneAndUpdate({ id: companyId,
      ifoodOrdersUsed: { $gte: 1 }, ifoodCreditRefundedOrderIds: { $ne: orderId } } as any,
      { $inc: { ifoodOrdersAvailable: 1, ifoodOrdersUsed: -1 }, $addToSet: { ifoodCreditRefundedOrderIds: orderId },
        $set: { updatedAt: addHours(new Date(), -3) } } as any, { returnDocument: 'after' });
    const result = updated.value || await this.findCompanyOrFail(companyId);
    if (!result.ifoodCreditRefundedOrderIds?.includes(orderId)) throw new BadRequestException('Não foi possível estornar o crédito.');
    await this.ensureOrderCreditHistory(result, orderId, 'REFUND', reason);
    return result;
  }

  buildSummary(company: UserEntity) {
    return {
      companyId: company.id,
      companyName: company.name,
      ifoodOrdersReleased: company.ifoodOrdersReleased || 0,
      ifoodOrdersUsed: company.ifoodOrdersUsed || 0,
      ifoodOrdersAvailable: company.ifoodOrdersAvailable || 0,
      useIfoodIntegration: Boolean(company.useIfoodIntegration),
      ifoodMerchantId: company.ifoodMerchantId || '',
    };
  }

  async getCompanySummary(companyId: string, requestUser: UserRequest) {
    const company = await this.findCompanyOrFail(companyId);

    if (
      requestUser.type === UserType.SHOPKEEPER ||
      requestUser.type === UserType.SHOPKEEPERADMIN
    ) {
      if (requestUser.id !== companyId) {
        throw new ForbiddenException(
          'Você só pode visualizar os dados da própria empresa.',
        );
      }
    } else {
      this.ensureCanManageCredits(requestUser);
      this.ensureCompanyAccess(requestUser, company);
    }

    return this.buildSummary(company);
  }

  async getCompanyHistory(companyId: string, requestUser: UserRequest) {
    const company = await this.findCompanyOrFail(companyId);

    if (
      requestUser.type === UserType.SHOPKEEPER ||
      requestUser.type === UserType.SHOPKEEPERADMIN
    ) {
      if (requestUser.id !== companyId) {
        throw new ForbiddenException(
          'Você só pode visualizar os dados da própria empresa.',
        );
      }
    } else {
      this.ensureCanManageCredits(requestUser);
      this.ensureCompanyAccess(requestUser, company);
    }

    const history = await this.creditHistoryRepository.find({
      where: { companyId },
      order: { createdAt: 'DESC' },
      take: 100,
    });

    return {
      summary: this.buildSummary(company),
      history,
    };
  }

  async getMySummary(requestUser: UserRequest) {
    if (
      requestUser.type !== UserType.SHOPKEEPER &&
      requestUser.type !== UserType.SHOPKEEPERADMIN
    ) {
      throw new ForbiddenException('Apenas empresas possuem esse resumo.');
    }

    const company = await this.findCompanyOrFail(requestUser.id);
    return this.buildSummary(company);
  }

  async getMyHistory(requestUser: UserRequest) {
    if (
      requestUser.type !== UserType.SHOPKEEPER &&
      requestUser.type !== UserType.SHOPKEEPERADMIN
    ) {
      throw new ForbiddenException('Apenas empresas possuem esse histórico.');
    }

    return this.getCompanyHistory(requestUser.id, requestUser);
  }

  async getCreditSummaryForIntegratedCompanies(requestUser: UserRequest) {
    this.ensureCanManageCredits(requestUser);

    const where: any = {
      useIfoodIntegration: true,
      type: { $in: [UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN] },
    };

    if (requestUser.type === UserType.ADMIN) {
      where.cityId = requestUser.cityId;
    }

    const companies = await this.userRepository.find({ where, take: 1000 });
    return companies.map((company) => this.buildSummary(company));
  }
}