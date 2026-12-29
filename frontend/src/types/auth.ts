export type AuthUser = {
  id: string;
  name: string;
  email: string;
  hasLocalPassword: boolean;
  hasRecoveryCode: boolean;
  virkiLinked: boolean;
  linkedProvider?: 'virki' | 'google' | null;
  linkedIdp?: 'google' | null;
  salary: number;
  salaryReceiveDay: number | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
};
