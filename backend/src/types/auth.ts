export type PublicUser = {
  id: string;
  name: string;
  email: string;
  hasLocalPassword: boolean;
  hasRecoveryCode: boolean;
  virkiLinked: boolean;
  salary: number;
  salaryReceiveDay: number | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
};
