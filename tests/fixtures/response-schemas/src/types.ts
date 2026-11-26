export interface ProjectSummary {
  id: string;
  name: string;
  archived: boolean;
}

export interface InvoiceDto {
  invoiceNumber: string;
  total: number;
  paid: boolean;
}
