import { Column, Entity, ObjectIdColumn } from 'typeorm';
import { ObjectId } from 'mongodb';

// A permanent order-level arbitration record. No TTL: retrying an old order
// after the establishment changes integration must not create a second courier.
@Entity()
export class MenuFlowRouteEntity {
  @ObjectIdColumn() internalId: ObjectId;
  @Column() key: string;
  @Column() owner: 'OWN' | 'RAPPIDEX';
  @Column() restaurantId: string;
  @Column() reason: string;
  @Column() createdAt: Date;
}
