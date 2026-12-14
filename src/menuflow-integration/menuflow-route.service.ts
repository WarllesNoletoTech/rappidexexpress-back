import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ObjectId } from 'mongodb';
import { createHash } from 'node:crypto';
import { MongoRepository } from 'typeorm';
import { MenuFlowRouteEntity } from '../database/entities/menuflow-route.entity';

export type RouteOwner = 'OWN' | 'RAPPIDEX';
export function routingKey(source:'MENU_FLOW'|'IFOOD',orderId:string,merchantId=''){
  return JSON.stringify([source,merchantId,orderId]);
}
@Injectable()
export class MenuFlowRouteService {
  constructor(@InjectRepository(MenuFlowRouteEntity) private readonly routes:MongoRepository<MenuFlowRouteEntity>){}
  private id(key:string){return new ObjectId(createHash('sha256').update(key).digest('hex').slice(0,24));}
  async read(key:string) {
    // Native _id is unique even if automatic schema synchronization is disabled.
    const row=await this.routes.findOne({where:{_id:this.id(key)} as any});
    if(row&&row.key!==key)throw new ConflictException('Reserva logística divergente.');
    return row;
  }
  async claim(key:string,owner:RouteOwner,restaurantId:string,reason:string){
    try {
      await this.routes.updateOne({_id:this.id(key)} as any,
        {$setOnInsert:{key,owner,restaurantId,reason,createdAt:new Date()}} as any,{upsert:true});
    }catch(e){if((e as {code?:number}).code!==11000)throw e;}
    const row=await this.read(key);
    if(!row)throw new ConflictException('Sem confirmação da reserva logística.');
    // Native iFood imports do not necessarily have a Menu Flow company ID.
    // A reservation for a different owner can never be overwritten.
    return row;
  }
}
