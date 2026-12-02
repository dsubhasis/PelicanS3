import { type FormEvent, useEffect, useState } from "react";
import {
  Box,
  Button,
  Divider,
  IconButton,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  ListSubheader,
  TextField,
  Typography,
} from "@mui/material";
import { Delete, Folder, Lock, Public } from "@mui/icons-material";
import { PelicanClientProvider } from "@pelicanplatform/hooks";
import { AuthenticatedClient } from "@pelicanplatform/components";
import { DeviceAuthBridge } from "./DeviceLogin";
import { normalizeObjectUrl } from "./pelican";
import { type S3Destination, loadDestinations, saveDestinations } from "./s3";
import { S3Destinations } from "./S3Destinations";
import { Send } from "./Send";

interface Bookmark {
  name: string;
  url: string;
  private?: boolean;
}

const DEFAULT_BOOKMARKS: Bookmark[] = [
  // Public OSDF namespaces, so a first run has something to browse without logging in.
  { name: "Pelican test files", url: "pelican://osg-htc.org/pelicanplatform/test" },
  { name: "OSPool public data", url: "pelican://osg-htc.org/ospool/uc-shared/public" },
  { name: "NDP public data", url: "pelican://osg-htc.org/ndp/public" },
];
const BOOKMARKS_KEY = "pelican-mac-bookmarks";

function loadBookmarks(): Bookmark[] {
  try {
    const raw = localStorage.getItem(BOOKMARKS_KEY);
    if (raw) return JSON.parse(raw) as Bookmark[];
  } catch {}
  return DEFAULT_BOOKMARKS;
}

function saveBookmarks(b: Bookmark[]) {
  try {
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(b));
  } catch {}
}

/** AuthenticatedClient seeds itself from ?url on mount, so keep it in step with the selection. */
function setUrlParam(url: string) {
  const params = new URLSearchParams(window.location.search);
  params.set("url", url);
  window.history.replaceState(null, "", `?${params.toString()}`);
}

export default function App() {
  const [bookmarks, setBookmarks] = useState<Bookmark[]>(loadBookmarks);
  const [active, setActive] = useState<string>(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("url");
    return fromUrl ?? loadBookmarks()[0]?.url ?? DEFAULT_BOOKMARKS[0].url;
  });
  const [newUrl, setNewUrl] = useState("");
  const [newName, setNewName] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [destinations, setDestinations] = useState<S3Destination[]>(loadDestinations);

  useEffect(() => saveDestinations(destinations), [destinations]);

  useEffect(() => saveBookmarks(bookmarks), [bookmarks]);

  const open = (url: string) => {
    setUrlParam(url);
    setActive(url);
  };

  const add = (e: FormEvent) => {
    e.preventDefault();
    try {
      const url = normalizeObjectUrl(newUrl);
      const name = newName.trim() || url.replace(/^pelican:\/\/[^/]+/, "");
      setBookmarks((b) => [...b.filter((x) => x.url !== url), { name, url }]);
      setNewUrl("");
      setNewName("");
      setFormError(null);
      open(url);
    } catch (err) {
      setFormError((err as Error).message);
    }
  };

  return (
    <Box display="flex" height="100vh" overflow="hidden">
      <Box
        component="nav"
        width={270}
        flexShrink={0}
        borderRight={1}
        borderColor="divider"
        display="flex"
        flexDirection="column"
        bgcolor="background.paper"
      >
        <Box px={2} pt={2} pb={1}>
          <Typography variant="h6" fontWeight={600}>
            Pelican
          </Typography>
          <Typography variant="caption" color="text.secondary">
            OSDF / Pelican data browser
          </Typography>
        </Box>
        <List dense sx={{ flexGrow: 1, overflowY: "auto" }} subheader={<ListSubheader>Bookmarks</ListSubheader>}>
          {bookmarks.map((b) => (
            <ListItemButton
              key={b.url}
              selected={active.startsWith(b.url)}
              onClick={() => open(b.url)}
              sx={{ "& .del": { visibility: "hidden" }, "&:hover .del": { visibility: "visible" } }}
            >
              <ListItemIcon sx={{ minWidth: 32 }}>
                {b.private || /\/private(\/|$)/.test(b.url) ? <Lock fontSize="small" /> : b.url.includes("/public") ? <Public fontSize="small" /> : <Folder fontSize="small" />}
              </ListItemIcon>
              <ListItemText
                primary={b.name}
                secondary={b.url.replace(/^pelican:\/\/osg-htc\.org/, "osdf://")}
                secondaryTypographyProps={{ noWrap: true, fontSize: 11 }}
              />
              <IconButton
                className="del"
                size="small"
                aria-label={`Remove ${b.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setBookmarks((all) => all.filter((x) => x.url !== b.url));
                }}
              >
                <Delete fontSize="inherit" />
              </IconButton>
            </ListItemButton>
          ))}
        </List>
        <Divider />
        <S3Destinations destinations={destinations} onChange={setDestinations} />
        <Divider />
        <Box component="form" onSubmit={add} p={2} display="flex" flexDirection="column" gap={1}>
          <TextField
            size="small"
            label="osdf:/// or pelican:// URL"
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            error={!!formError}
            helperText={formError ?? " "}
          />
          <TextField size="small" label="Name (optional)" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <Button type="submit" variant="contained" size="small" disabled={!newUrl.trim()}>
            Add bookmark
          </Button>
        </Box>
      </Box>

      <Box component="main" flexGrow={1} overflow="auto" p={3}>
        {/* Remount per location so the provider re-resolves federation/namespace cleanly. */}
        <PelicanClientProvider key={active} initialObjectUrl={active} enableAuth={true}>
          <DeviceAuthBridge toolbar={<Send destinations={destinations} />}>
            <AuthenticatedClient />
          </DeviceAuthBridge>
        </PelicanClientProvider>
      </Box>
    </Box>
  );
}
