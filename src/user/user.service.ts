import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { MongoRepository } from 'typeorm';
import * as bcrypt from 'bcryptjs';
import { InjectRepository } from '@nestjs/typeorm';
import { v4 as uuid } from 'uuid';
import { ObjectId } from 'mongodb';

import {
  CityEntity,
  DeliveryEntity,
  LogEntity,
  UserEntity,
} from '../database/entities';
import {
  CreateUserDto,
  ListUserQueryDTO,
  ListUsersResult,
  UpdateUserDto,
  UserResult,
} from './dto';
import { StatusDelivery, UserType } from '../shared/constants/enums.constants';
import { UserRequest } from '../shared/interfaces';
import { addHours } from 'date-fns';
import { UpdateMenuFlowIntegrationDto } from './dto/menu-flow-integration.dto';
import { IfoodImportService } from '../ifood/ifood-import.service';
import { canonicalCompanyId,companyIdQuery } from '../menuflow-integration/company-id';

type MotoboyDeliverySummary = {
  name: string;
  lastDeliveryDate: DeliveryEntity[];
  id: string;
};

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);
  constructor(
    @InjectRepository(UserEntity)
    private readonly userRepository: MongoRepository<UserEntity>,
    @InjectRepository(DeliveryEntity)
    private readonly deliveryRepository: MongoRepository<DeliveryEntity>,
    @InjectRepository(LogEntity)
    private readonly logRepository: MongoRepository<LogEntity>,
    @InjectRepository(CityEntity)
    private readonly cityRepository: MongoRepository<CityEntity>,
    private readonly ifoodImportService: IfoodImportService,
  ) {}

  private async validatedMenuFlowCompanyId(value:unknown,enabled:boolean,type:UserType,exclude?:string){
    const text=String(value??'').trim();
    if(!text&&!enabled)return '';
    const normalized=canonicalCompanyId(text);
    if(!normalized)throw new BadRequestException('Informe o ID válido do estabelecimento no Menu Flow.');
    if(![UserType.SHOPKEEPER,UserType.SHOPKEEPERADMIN].includes(type))
      throw new BadRequestException('A integração Menu Flow pertence a um estabelecimento.');
    const duplicate=await this.userRepository.findOne({where:{
      menuFlowCompanyId:companyIdQuery(normalized),...(exclude?{id:{$ne:exclude}}:{})
    } as any});
    if(duplicate)throw new BadRequestException('Este ID Menu Flow já está vinculado a outra empresa.');
    return normalized;
  }

  async createUser(
    data: CreateUserDto,
    requestUser: UserRequest,
  ): Promise<UserResult> {
    const existsUserWithThisUsername = await this.userRepository.findOneBy({
      user: data.user,
    });

    if (existsUserWithThisUsername) {
      throw new BadRequestException('Já existe um usuário com esse user.');
    }

    const requester = await this.findUserOrFail(requestUser.id);

    const salt = await bcrypt.genSalt();
    const passHash = await bcrypt.hash(data.password, salt);

    const phone = this.normalizePhone(data.phone);
    const managerWhatsapp = this.normalizePhone(data.managerWhatsapp);

    const city = await this.resolveCity(data.cityId, requester);
    const useIfoodIntegration = Boolean(data.useIfoodIntegration);
    const usesExternalIfoodPdv = useIfoodIntegration
      ? Boolean(data.usesExternalIfoodPdv)
      : false;
    const ifoodWithoutPreparationTime = useIfoodIntegration
      ? Boolean(data.ifoodWithoutPreparationTime)
      : false;
    const ifoodMerchants = this.normalizeIfoodMerchants(data.ifoodMerchants);
    const ifoodMerchantId = useIfoodIntegration
      ? (data.ifoodMerchantId?.trim() ?? ifoodMerchants[0]?.merchantId ?? '')
      : '';
    const menuFlowEnabled = Boolean(data.menuFlowEnabled);
    const menuFlowCompanyId = await this.validatedMenuFlowCompanyId(data.menuFlowCompanyId,menuFlowEnabled,data.type);

    try {
      const newUser = await this.userRepository.save({
        id: uuid(),
        ...data,
        cityId: city.id.toHexString(),
        phone,
        managerWhatsapp,
        password: passHash,
        useIfoodIntegration,
        usesExternalIfoodPdv,
        ifoodWithoutPreparationTime,
        ifoodMerchantId,
        ifoodMerchants,
        ifoodClientId: '',
        ifoodClientSecret: '',
        ifoodOrdersReleased: Number(data.ifoodOrdersReleased || 0),
        ifoodOrdersUsed: Number(data.ifoodOrdersUsed || 0),
        ifoodOrdersAvailable: Number(data.ifoodOrdersAvailable || 0),
        menuFlowEnabled,
        menuFlowCompanyId: menuFlowCompanyId || null,
        isActive: true,
        createdAt: addHours(new Date(), -3),
        updatedAt: addHours(new Date(), -3),
      });

      this.triggerIfoodInitialSync(newUser, {
        useIfoodIntegrationChanged: true,
        ifoodMerchantIdChanged: true,
        ifoodMerchantsChanged: true,
        isActiveChanged: true,
        usesExternalIfoodPdvChanged: true,
        ifoodWithoutPreparationTimeChanged: true,
      });

      return UserResult.fromEntity(newUser);
    } catch (error) {
      throw error;
    }
  }

  async listUsers(
    userId: string,
    queryParams: ListUserQueryDTO,
  ): Promise<ListUsersResult> {
    const userFinded = await this.findUserOrFail(userId);

    const order = {
      name: 'ASC',
    };

    const skip = (queryParams.page - 1) * queryParams.itemsPerPage;
    const take = queryParams.itemsPerPage;
    let where = {};
    where['isActive'] = true;

    if (userFinded.type !== UserType.SUPERADMIN) {
      where['cityId'] = userFinded.cityId;
    }
    let users = [];

    if (queryParams.isNotActive) {
      where['isActive'] = false;
    }

    if (queryParams.type) {
      if (
        userFinded.type === UserType.ADMIN ||
        userFinded.type === UserType.SUPERADMIN
      ) {
        if (queryParams.type === UserType.SHOPKEEPER) {
          where = {
            ...where,
            type: { $in: [UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN] },
          };
        } else {
          where = { ...where, type: queryParams.type };
        }
      } else if (userFinded.type === UserType.MOTOBOY) {
        if (queryParams.type === UserType.MOTOBOY) {
          return ListUsersResult.fromEntities([userFinded], 1, 1);
        } else {
          where = {
            ...where,
            type: { $in: [UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN] },
          };
        }
      } else if (
        //Se ele for um lojista ou um lojista admin, só pode ver ele mesmo como lojista
        userFinded.type === UserType.SHOPKEEPER ||
        userFinded.type === UserType.SHOPKEEPERADMIN
      ) {
        if (queryParams.type === UserType.SHOPKEEPER) {
          return ListUsersResult.fromEntities([userFinded], 1, 1);
        } else {
          where = {
            ...where,
            type: queryParams.type,
          };
        }
      }
    }

    try {
      users = await this.userRepository.find({ where, skip, take, order });
    } catch (error) {
      throw error;
    }

    return ListUsersResult.fromEntities(users, users.length, queryParams.page);
  }

  async updateMenuFlowIntegration(userId: string, data: UpdateMenuFlowIntegrationDto, requestUser: UserRequest) {
    const requester = await this.findUserOrFail(requestUser.id);
    if (![UserType.ADMIN, UserType.SUPERADMIN].includes(requester.type)) throw new UnauthorizedException('Acesso restrito à administração.');
    const company = await this.findUserOrFail(userId);
    this.ensureCityAccess(requester, company.cityId);
    if (![UserType.SHOPKEEPER, UserType.SHOPKEEPERADMIN].includes(company.type)) throw new BadRequestException('Selecione um estabelecimento.');
    const normalized=await this.validatedMenuFlowCompanyId(data.menuFlowCompanyId??company.menuFlowCompanyId,
      data.menuFlowEnabled,company.type,company.id);
    try {
      const result = await this.userRepository.updateOne({ id: company.id } as any, {
        $set: { menuFlowEnabled: data.menuFlowEnabled, updatedAt: addHours(new Date(), -3), ...(normalized ? { menuFlowCompanyId: normalized } : {}) },
        ...(!normalized ? { $unset: { menuFlowCompanyId: '' } } : {}),
      } as any);
      if (!result.matchedCount) throw new BadRequestException('Empresa não encontrada.');
    } catch (error: any) {
      if (error?.code === 11000) throw new BadRequestException('Este ID Menu Flow já está vinculado a outra empresa.');
      throw error;
    }
    return UserResult.fromEntity(await this.findUserOrFail(company.id));
  }

  async updateUser(
    data: UpdateUserDto,
    userId: string,
    requestUser: UserRequest,
  ) {
    const requester = await this.findUserOrFail(requestUser.id);
    const userToUpdate = await this.findUserOrFail(userId);

    this.ensureCityAccess(requester, userToUpdate.cityId);

    let cityId = userToUpdate.cityId;
    if (data.cityId) {
      const city = await this.resolveCity(data.cityId, requester);
      cityId = city.id.toHexString();
    }

    try {
      const useIfoodIntegration =
        data.useIfoodIntegration ?? userToUpdate.useIfoodIntegration ?? false;
      const usesExternalIfoodPdv = useIfoodIntegration
        ? (data.usesExternalIfoodPdv ?? userToUpdate.usesExternalIfoodPdv ?? false)
        : false;
      const ifoodWithoutPreparationTime = useIfoodIntegration
        ? (
            data.ifoodWithoutPreparationTime ??
            userToUpdate.ifoodWithoutPreparationTime ??
            false
          )
        : false;

      const ifoodMerchantId = useIfoodIntegration
        ? (
            data.ifoodMerchantId ??
            userToUpdate.ifoodMerchantId ??
            data.ifoodMerchants?.[0]?.merchantId ??
            userToUpdate.ifoodMerchants?.[0]?.merchantId ??
            ''
          ).trim()
        : '';
      const ifoodMerchants = this.normalizeIfoodMerchants(
        data.ifoodMerchants ?? userToUpdate.ifoodMerchants,
      );
      const phone =
        data.phone !== undefined
          ? this.normalizePhone(data.phone) || userToUpdate.phone
          : userToUpdate.phone;

      const managerWhatsapp =
        data.managerWhatsapp !== undefined
          ? this.normalizePhone(data.managerWhatsapp)
          : userToUpdate.managerWhatsapp ?? '';

      const menuFlowEnabled =
        data.menuFlowEnabled ?? userToUpdate.menuFlowEnabled ?? false;
      const menuFlowCompanyId = data.menuFlowCompanyId!==undefined||data.menuFlowEnabled!==undefined
        ? await this.validatedMenuFlowCompanyId(data.menuFlowCompanyId??userToUpdate.menuFlowCompanyId,
          menuFlowEnabled,data.type??userToUpdate.type,userToUpdate.id)
        : userToUpdate.menuFlowCompanyId;

      const patch = {
        ...data,
        cityId,
        phone,
        managerWhatsapp,
        useIfoodIntegration,
        usesExternalIfoodPdv,
        ifoodWithoutPreparationTime,
        ifoodMerchantId,
        ifoodMerchants,
        ifoodClientId: '',
        ifoodClientSecret: '',
        menuFlowEnabled,
        menuFlowCompanyId: menuFlowCompanyId || null,
        updatedAt: addHours(new Date(), -3),
      };
      const fields = Object.fromEntries(Object.entries(patch).filter(([key,value])=>value!==undefined && !['id','internalId','ifoodCreditConsumedOrderIds','ifoodCreditRefundedOrderIds'].includes(key)));
      const condition:any = {id:userId};
      for (const key of ['ifoodOrdersReleased','ifoodOrdersUsed','ifoodOrdersAvailable']) {
        if (Object.prototype.hasOwnProperty.call(fields,key)) condition[key] = (userToUpdate as any)[key] ?? null;
      }
      const saved = await this.userRepository.updateOne(condition,{$set:fields} as any);
      if (!saved.matchedCount) throw new BadRequestException('Cadastro ou saldo alterado durante a edição. Atualize e tente novamente.');
      const changedUser = await this.findUserOrFail(userId);

      this.triggerIfoodInitialSync(changedUser, {
        useIfoodIntegrationChanged:
          useIfoodIntegration !== Boolean(userToUpdate.useIfoodIntegration),
        ifoodMerchantIdChanged:
          ifoodMerchantId !== String(userToUpdate.ifoodMerchantId || '').trim(),
        ifoodMerchantsChanged:
          JSON.stringify(ifoodMerchants) !==
          JSON.stringify(this.normalizeIfoodMerchants(userToUpdate.ifoodMerchants)),
        isActiveChanged:
          Boolean(changedUser.isActive) !== Boolean(userToUpdate.isActive),
        usesExternalIfoodPdvChanged:
          usesExternalIfoodPdv !== Boolean(userToUpdate.usesExternalIfoodPdv),
        ifoodWithoutPreparationTimeChanged:
          ifoodWithoutPreparationTime !==
          Boolean(userToUpdate.ifoodWithoutPreparationTime),
      });

      return UserResult.fromEntity(changedUser);
    } catch (error) {
      throw error;
    }
  }

  private normalizePhone(phone?: string) {
    const digits = String(phone ?? '').replace(/\D/g, '');

    if (digits.length === 11 && !digits.startsWith('55')) {
      return `55${digits}`;
    }

    return digits;
  }

  private triggerIfoodInitialSync(
    company: UserEntity,
    changes: {
      useIfoodIntegrationChanged: boolean;
      ifoodMerchantIdChanged: boolean;
      isActiveChanged: boolean;
      usesExternalIfoodPdvChanged: boolean;
      ifoodWithoutPreparationTimeChanged: boolean;
      ifoodMerchantsChanged: boolean;
    },
  ) {
    const hasRelevantChange =
      changes.useIfoodIntegrationChanged ||
      changes.ifoodMerchantIdChanged ||
      changes.isActiveChanged ||
      changes.usesExternalIfoodPdvChanged ||
      changes.ifoodWithoutPreparationTimeChanged;
    const hasMerchantsChanged = changes.ifoodMerchantsChanged;

    if (!hasRelevantChange && !hasMerchantsChanged) {
      return;
    }

    if (
      !company.useIfoodIntegration ||
      !company.isActive ||
      !this.getActiveMerchantIds(company).length
    ) {
      return;
    }

    this.ifoodImportService
      .retryPendingImportsForCompany(company.id)
      .then(() =>
        this.logger.log(
          `ifood_initial_sync_triggered companyId=${company.id} merchants=${this.getActiveMerchantIds(company).map((merchantId) => this.maskMerchantId(merchantId)).join(',')}`,
        ),
      )
      .catch((error) =>
        this.logger.error(
          `ifood_initial_sync_failed companyId=${company.id} merchants=${this.getActiveMerchantIds(company).map((merchantId) => this.maskMerchantId(merchantId)).join(',')} error=${error?.message || error}`,
        ),
      );
  }

  private maskMerchantId(merchantId?: string) {
    const normalized = String(merchantId || '').trim();
    if (!normalized) {
      return 'n/a';
    }
    return `***${normalized.slice(-4)}`;
  }

  private normalizeIfoodMerchants(merchants: any): Array<any> {
    if (!Array.isArray(merchants)) {
      return [];
    }
    return merchants
      .map((merchant) => ({
        merchantId: String(merchant?.merchantId || '').trim(),
        name: String(merchant?.name || '').trim(),
        enabled: merchant?.enabled !== false,
        pickupAddress: String(merchant?.pickupAddress || '').trim() || undefined,
      }))
      .filter((merchant) => merchant.merchantId);
  }

  private getActiveMerchantIds(company: UserEntity): string[] {
    const fromList = this.normalizeIfoodMerchants(company.ifoodMerchants)
      .filter((merchant) => merchant.enabled)
      .map((merchant) => merchant.merchantId);
    if (fromList.length) {
      return fromList;
    }
    const legacy = String(company.ifoodMerchantId || '').trim();
    return legacy ? [legacy] : [];
  }

  private ensureCityAccess(requester: UserEntity, resourceCityId: string) {
    if (
      requester.type !== UserType.SUPERADMIN &&
      String(requester.cityId || '') !== String(resourceCityId || '')
    ) {
      throw new UnauthorizedException(
        'Você não tem permissão para acessar recursos de outra cidade.',
      );
    }
  }

  private async findUserOrFail(userId: string): Promise<UserEntity> {
    const user = await this.userRepository.findOneBy({ id: userId });

    if (!user) {
      throw new BadRequestException('Usuário não encontrado.');
    }

    return user;
  }

  private async resolveCity(
    id?: string,
    requestingUser?: UserEntity,
  ): Promise<CityEntity> {
    if (id) {
      const city = await this.cityRepository.findOne({
        where: { _id: new ObjectId(id) },
      });

      if (!city) {
        throw new BadRequestException('Cidade informada não encontrada.');
      }

      if (requestingUser) {
        this.ensureCityAccess(requestingUser, city.id.toHexString());
      }

      return city;
    }

    if (requestingUser && requestingUser.type !== UserType.SUPERADMIN) {
      if (!requestingUser.cityId) {
        throw new BadRequestException('Usuário não possui cidade cadastrada.');
      }

      const city = await this.cityRepository.findOne({
        where: { _id: new ObjectId(requestingUser.cityId) },
      });

      if (!city) {
        throw new BadRequestException('Cidade do usuário não encontrada.');
      }

      return city;
    }

    const [defaultCity] = await this.cityRepository.find({
      order: { name: 'ASC' },
      take: 1,
    });

    if (!defaultCity) {
      throw new BadRequestException('Nenhuma cidade cadastrada.');
    }

    return defaultCity;
  }

  async resetUserPassword(userId: string, requestUser: UserRequest) {
    const requester = await this.findUserOrFail(requestUser.id);
    const existsUserWithThisUsername = await this.userRepository.findOneBy({
      id: userId,
    });

    if (!existsUserWithThisUsername) {
      throw new BadRequestException('Não existe um usuário com esse user.');
    }

    this.ensureCityAccess(requester, existsUserWithThisUsername.cityId);

    const salt = await bcrypt.genSalt();
    const passHash = await bcrypt.hash('123456', salt);

    try {
      await this.userRepository.updateOne({id:userId},{$set:{password:passHash,updatedAt:addHours(new Date(),-3)}} as any);
      const changedUser = await this.findUserOrFail(userId);
      return UserResult.fromEntity(changedUser);
    } catch (error) {
      throw error;
    }
  }

  async getMyself(userId: string) {
    try {
      const myself = await this.userRepository.findOneBy({
        id: userId,
      });
      return UserResult.fromEntity(myself);
    } catch (error) {
      throw error;
    }
  }

  async findUserByUsername(user: string, requestUser: UserRequest) {
    const requester = await this.findUserOrFail(requestUser.id);

    try {
      const userFinded = await this.userRepository.findOneBy({
        user,
      });

      if (!userFinded) {
        throw new BadRequestException('Usuário não encontrado.');
      }

      this.ensureCityAccess(requester, userFinded.cityId);
      return UserResult.fromEntity(userFinded);
    } catch (error) {
      throw error;
    }
  }

  async findMotoboys(
    requestUser: UserRequest,
  ): Promise<Record<string, string>[]> {
    const requester = await this.findUserOrFail(requestUser.id);

    let where;
    const order = {
      name: 'ASC',
    };

    if (requester.type === UserType.MOTOBOY) {
      where = { id: requester.id };
    } else {
      where = {
        type: UserType.MOTOBOY,
      };
    }

    // O seletor usa a cidade salva no perfil do administrador. Não mistura
    // entregadores de outras cidades (nem usa uma lista paginada de usuários).
    const requesterCityId = String(requester.cityId || '').trim();
    if (requester.type !== UserType.SUPERADMIN && !requesterCityId) {
      throw new BadRequestException('Administrador sem cidade vinculada. Configure a cidade no cadastro.');
    }

    if (requesterCityId) {
      // Cadastros legados podem guardar a cidade como ObjectId no Mongo,
      // enquanto os cadastros recentes utilizam string hexadecimal.
      const cityIds: Array<string | ObjectId> = [requesterCityId];
      if (ObjectId.isValid(requesterCityId)) {
        cityIds.push(new ObjectId(requesterCityId));
      }
      where = {
        ...where,
        cityId: cityIds.length > 1 ? { $in: cityIds } : requesterCityId,
      };
    }
    try {
      const motoboys = await this.userRepository.find({
        where,
        order,
      });

      const scopedMotoboys = motoboys.filter(
        (motoboy) =>
          motoboy.type === UserType.MOTOBOY &&
          (!requesterCityId || String(motoboy.cityId || '').trim() === requesterCityId),
      );

      let motoboysWithDeliveriesCount: MotoboyDeliverySummary[];

      try {
        motoboysWithDeliveriesCount =
          await this.buildMotoboyDeliverySummariesOptimized(
            scopedMotoboys,
            requesterCityId,
          );
      } catch (optimizationError: any) {
        this.logger.warn(
          `Agregação otimizada de motoboys falhou; usando consulta legada sem interromper o painel. ${optimizationError?.message || optimizationError}`,
        );
        try {
          motoboysWithDeliveriesCount =
            await this.buildMotoboyDeliverySummariesLegacy(
              scopedMotoboys,
              requesterCityId,
            );
        } catch (legacyError: any) {
          // Falha no cálculo do total/última entrega não pode ocultar TODA
          // a lista. A atribuição deve continuar disponível por cidade.
          this.logger.warn(
            `Falha na consulta legada de contagens dos motoboys: ${legacyError?.message || legacyError}`,
          );
          motoboysWithDeliveriesCount = scopedMotoboys.map((motoboy) => ({
            name: `${motoboy.name} - 0`,
            lastDeliveryDate: [],
            id: motoboy.id,
          }));
        }
      }

      const summaries = await this.changeNameForMotoboy(motoboysWithDeliveriesCount);
      // Keep the full city list for existing screens. The iFood reassignment
      // selector can mark only actually unavailable candidates, not old blocks.
      const byId = new Map(scopedMotoboys.map((driver) => [driver.id, driver]));
      return summaries.map((summary) => {
        const driver = byId.get(summary.id);
        return {
          ...summary,
          cityId: String(driver?.cityId || '').trim(),
          assignmentIssue: driver?.isActive !== true ? 'Cadastro inativo' : driver.blocked ? 'Bloqueado' : '',
        };
      });
    } catch (error) {
      throw error;
    }
  }

  private async buildMotoboyDeliverySummariesOptimized(
    motoboys: UserEntity[],
    requesterCityId?: string,
  ): Promise<MotoboyDeliverySummary[]> {
    const motoboyIds = motoboys.map((motoboy) => motoboy.id).filter(Boolean);

    if (motoboyIds.length === 0) {
      return [];
    }

    const activeMatch: Record<string, any> = {
      isActive: true,
      ifoodOperationallyReleased: { $ne: true },
      'motoboy.id': { $in: motoboyIds },
      status: {
        $nin: [StatusDelivery.FINISHED, StatusDelivery.CANCELED],
      },
    };

    if (requesterCityId) {
      activeMatch['establishment.cityId'] = requesterCityId;
    }

    const activeCounts = await this.deliveryRepository
      .aggregate([
        { $match: activeMatch },
        {
          $group: {
            _id: '$motoboy.id',
            count: { $sum: 1 },
          },
        },
      ] as any)
      .toArray();

    const activeCountByMotoboyId = new Map<string, number>();
    for (const item of activeCounts || []) {
      activeCountByMotoboyId.set(
        String(item?._id || ''),
        Number(item?.count) || 0,
      );
    }

    return Promise.all(
      motoboys.map(async (motoboy) => {
        const lastDeliveryWhere: Record<string, any> = {
          'motoboy.id': motoboy.id,
          status: StatusDelivery.FINISHED,
        };

        if (requesterCityId) {
          lastDeliveryWhere['establishment.cityId'] = requesterCityId;
        }

        let lastDelivery: DeliveryEntity[] = [];
        try {
          lastDelivery = await this.deliveryRepository.find({
            where: lastDeliveryWhere,
            order: { finishedAt: 'DESC' },
            take: 1,
            select: { finishedAt: true } as any,
          });
        } catch (error: any) {
          this.logger.warn(`Última entrega indisponível para motoboy ${motoboy.id}: ${error?.message || error}`);
        }

        return {
          name: `${motoboy.name} - ${activeCountByMotoboyId.get(motoboy.id) || 0}`,
          lastDeliveryDate: lastDelivery || [],
          id: motoboy.id,
        };
      }),
    );
  }

  private async buildMotoboyDeliverySummariesLegacy(
    motoboys: UserEntity[],
    requesterCityId?: string,
  ): Promise<MotoboyDeliverySummary[]> {
    return Promise.all(
      motoboys.map(async (motoboy) => {
        const countWhere: Record<string, any> = {
          isActive: true,
          ifoodOperationallyReleased: { $ne: true },
          'motoboy.id': motoboy.id,
          status: {
            $nin: [StatusDelivery.FINISHED, StatusDelivery.CANCELED],
          },
        };

        const lastDeliveryWhere: Record<string, any> = {
          'motoboy.id': motoboy.id,
          status: StatusDelivery.FINISHED,
        };

        if (requesterCityId) {
          countWhere['establishment.cityId'] = requesterCityId;
          lastDeliveryWhere['establishment.cityId'] = requesterCityId;
        }

        const countDeliveries = await this.deliveryRepository.count(countWhere);
        const lastDelivery = await this.deliveryRepository.find({
          where: lastDeliveryWhere,
          order: { finishedAt: 'DESC' },
          take: 1,
        });

        return {
          name: `${motoboy.name} - ${countDeliveries}`,
          lastDeliveryDate: lastDelivery,
          id: motoboy.id,
        };
      }),
    );
  }

  async changeNameForMotoboy(
    motoboysWithDeliveriesCount: MotoboyDeliverySummary[],
  ): Promise<Record<string, string>[]> {
    const newArrayForMotoboys: Record<string, string>[] = [];
    motoboysWithDeliveriesCount.forEach((motoboy) => {
      let hour = 'sem ultima entrega';
      if (motoboy.lastDeliveryDate?.[0]?.finishedAt) {
        const finishedAtDate = new Date(motoboy.lastDeliveryDate[0].finishedAt);
        if (!Number.isNaN(finishedAtDate.getTime())) {
          hour = `${finishedAtDate.toISOString().substring(11, 16)} horas`;
        }
      }

      newArrayForMotoboys.push({
        name: `${motoboy.name} - ${hour}`,
        id: motoboy.id,
      });
    });

    return newArrayForMotoboys;
  }

  async updateUserNotification(
    data: UpdateUserDto,
    user: string,
    requestUser: UserRequest,
  ) {
    const requester = await this.findUserOrFail(requestUser.id);
    const existsUserWithThisUsername = await this.userRepository.findOneBy({
      user,
    });

    if (!existsUserWithThisUsername) {
      throw new BadRequestException('Não existe um usuário com esse user.');
    }

    this.ensureCityAccess(requester, existsUserWithThisUsername.cityId);

    const newLog = {
      id: uuid(),
      where: 'Atualizar notificação',
      type: 'Log para atualizar notificação',
      error: JSON.stringify(data.notification),
      user: existsUserWithThisUsername,
      status: 'notificação do usuário atualizada',
    };

    try {
      await this.userRepository.updateOne({id:existsUserWithThisUsername.id},{$set:{notification:data.notification,updatedAt:addHours(new Date(),-3)}} as any);
      const changedUser = await this.findUserOrFail(existsUserWithThisUsername.id);
      await this.logRepository.save(newLog);
      return UserResult.fromEntity(changedUser);
    } catch (error) {
      const newLogError = {
        id: uuid(),
        where: 'Atualizar notificação',
        type: 'Log para atualizar notificação',
        error: `${error}`,
        user: existsUserWithThisUsername,
        status: JSON.stringify(data.notification),
      };
      await this.logRepository.save(newLogError);
      throw error;
    }
  }


  async unblockUser(id: string, requestUser: UserRequest) {
    const requester = await this.findUserOrFail(requestUser.id);
    const userToUnblock = await this.findUserOrFail(id);

    this.ensureCityAccess(requester, userToUnblock.cityId);

    if (
      requester.type !== UserType.ADMIN &&
      requester.type !== UserType.SUPERADMIN
    ) {
      throw new UnauthorizedException(
        'Você não tem permissão para desbloquear usuários.',
      );
    }

    await this.userRepository.updateOne({id:userToUnblock.id},{$set:{blocked:false,blockedReason:null,unblockedAt:addHours(new Date(),-3),unblockedBy:requester.id,updatedAt:addHours(new Date(),-3)}} as any);
    const changedUser = await this.findUserOrFail(userToUnblock.id);

    return UserResult.fromEntity(changedUser);
  }

  async deleteUser(id: string, requestUser: UserRequest) {
    const requester = await this.findUserOrFail(requestUser.id);
    const userToDelete = await this.findUserOrFail(id);

    this.ensureCityAccess(requester, userToDelete.cityId);

    try {
      await this.userRepository.deleteOne({ id });

      return { status: 200, message: 'Usuário apagado com sucesso.' };
    } catch (error) {
      throw new InternalServerErrorException(
        'Ocorreu um erro na base de dados.',
      );
    }
  }
}
