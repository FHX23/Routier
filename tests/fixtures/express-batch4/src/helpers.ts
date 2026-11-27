export function sendJson(res: any, statusCode: number, data: unknown) {
  return res.status(statusCode).json(data);
}
