import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CssBaseline, ThemeProvider, createTheme, useMediaQuery } from "@mui/material";
import App from "./App";

// WKWebView (the macOS webview Tauri uses) has no Notification API, and the library's
// AuthenticatedClient reads Notification.permission on mount. Stub it so it doesn't throw.
if (typeof window !== "undefined" && !("Notification" in window)) {
  (window as unknown as { Notification: unknown }).Notification = {
    permission: "denied",
    requestPermission: async () => "denied",
  };
}

function Root() {
  const dark = useMediaQuery("(prefers-color-scheme: dark)");
  const theme = createTheme({
    palette: { mode: dark ? "dark" : "light", primary: { main: "#0b5cad" } },
    shape: { borderRadius: 8 },
  });
  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <App />
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>
);
