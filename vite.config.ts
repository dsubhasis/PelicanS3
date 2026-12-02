import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Tauri expects a fixed dev port and shouldn't have its output cleared.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  // One copy of React/MUI/the hooks package, so our DeviceAuthBridge and the library's
  // components share the same PelicanClientContext.
  resolve: { dedupe: ["react", "react-dom", "@mui/material", "@emotion/react", "@emotion/styled", "@pelicanplatform/hooks"] },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "safari15", sourcemap: false },
});
