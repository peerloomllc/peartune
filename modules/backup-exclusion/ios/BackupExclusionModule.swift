import ExpoModulesCore

// Keeps PearTune's folder out of iCloud Backup.
//
// Everything the worklet stores is in <Documents>/peartune (app/index.tsx): this
// phone's key, its libraries, settings, cached music and downloads. The key belongs
// to this phone only, and music can be downloaded again.
//
// Setting NSURLIsExcludedFromBackupKey on the directory covers everything beneath
// it. It is set again on every launch: the flag lives in the filesystem, so a new
// folder starts without it. Copied from PearNote.
public class BackupExclusionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BackupExclusion")

    // Mark `path` (a plain filesystem path, no file:// scheme) as excluded from
    // iCloud and iTunes backups. Returns false rather than throwing when the path
    // does not exist yet or the flag cannot be set - the caller treats this as
    // best-effort and the app must still run if it fails.
    AsyncFunction("exclude") { (path: String) -> Bool in
      var url = URL(fileURLWithPath: path)
      guard FileManager.default.fileExists(atPath: url.path) else { return false }
      do {
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        return true
      } catch {
        return false
      }
    }

    // Read the flag back, so the app can verify rather than assume. Returns nil
    // when the path does not exist or the value cannot be read.
    AsyncFunction("isExcluded") { (path: String) -> Bool? in
      let url = URL(fileURLWithPath: path)
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      return (try? url.resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup
    }
  }
}
