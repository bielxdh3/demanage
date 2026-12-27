export type PublicUser = {
  id: string;
  name: string;
  email: string;
  hasLocalPassword: boolean;
  hasRecoveryCode: boolean;
  virkiLinked: boolean;
  /** Which provider the linked identity (`virki*` columns) belongs to. */
  linkedProvider: 'virki' | 'google' | null;
  salary: number;
  salaryReceiveDay: number | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
};
