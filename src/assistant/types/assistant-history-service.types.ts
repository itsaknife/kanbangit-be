export interface Message {
  sequence: string;
  id: string;
  role: string;
  text: string;
  requestId: string;
  state: string;
  createdAt: Date;
}
