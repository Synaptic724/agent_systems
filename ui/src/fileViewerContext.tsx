import { createContext, useContext } from "react";

export interface FileViewerContextValue {
  openFile: (href: string, baseCwd?: string) => void;
}

const FileViewerContext = createContext<FileViewerContextValue | null>(null);

export const FileViewerProvider = FileViewerContext.Provider;

export function useFileViewer(): FileViewerContextValue | null {
  return useContext(FileViewerContext);
}
