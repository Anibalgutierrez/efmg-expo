export type Position =
  | 'ARQ'
  | 'DEF'
  | 'VOL'
  | 'DEL';

export interface Player {

  id: string;

  legacyId?: string;

  firstName: string;

  lastName: string;

  categoryId: string;

  number?: number;

  mainPosition: Position;

  secondaryPosition?: Position;

  tertiaryPosition?: Position;

}