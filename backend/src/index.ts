import { createApp } from "./transport/app";

const port = Number.parseInt(process.env.PORT ?? "3001", 10);
const app = createApp();

app.listen(port, () => {
  console.log(`FactoryFlow backend listening on http://localhost:${port}`);
});
