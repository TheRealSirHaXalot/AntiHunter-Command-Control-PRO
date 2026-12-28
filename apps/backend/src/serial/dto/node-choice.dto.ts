import { IsIn, IsString, Matches } from 'class-validator';

export class NodeChoiceDto {
  @IsString()
  @Matches(/^[A-Z0-9]{2,5}$/)
  node!: string;

  @IsIn(['node', 'radio'])
  use!: 'node' | 'radio';
}
