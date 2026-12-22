; Offers Aerogram under Settings > Apps > Default apps for email links. The person chooses there; nothing is taken over.
!macro customInstall
  ; For whom it was installed, so that an update goes to the same place (desktop/updates.mjs).
  FileOpen $0 "$INSTDIR\installed-for.txt" w
  FileWrite $0 "$installMode"
  FileClose $0
  WriteRegStr SHCTX "Software\Classes\Aerogram.mailto" "" "Email link"
  WriteRegStr SHCTX "Software\Classes\Aerogram.mailto" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\Aerogram.mailto\DefaultIcon" "" "$INSTDIR\Aerogram.exe,0"
  WriteRegStr SHCTX "Software\Classes\Aerogram.mailto\shell\open\command" "" '"$INSTDIR\Aerogram.exe" "%1"'
  WriteRegStr SHCTX "Software\Clients\Mail\Aerogram" "" "Aerogram"
  WriteRegStr SHCTX "Software\Clients\Mail\Aerogram\Capabilities" "ApplicationName" "Aerogram"
  WriteRegStr SHCTX "Software\Clients\Mail\Aerogram\Capabilities" "ApplicationDescription" "Mail, calendar and contacts for all your accounts"
  WriteRegStr SHCTX "Software\Clients\Mail\Aerogram\Capabilities" "ApplicationIcon" "$INSTDIR\Aerogram.exe,0"
  WriteRegStr SHCTX "Software\Clients\Mail\Aerogram\Capabilities\URLAssociations" "mailto" "Aerogram.mailto"
  WriteRegStr SHCTX "Software\RegisteredApplications" "Aerogram" "Software\Clients\Mail\Aerogram\Capabilities"
!macroend
!macro customUnInstall
  ; An update takes the old version away first. The person's choices stay: starting with Windows, and Aerogram as the program for mail.
  ${ifNot} ${isUpdated}
  DeleteRegValue SHCTX "Software\RegisteredApplications" "Aerogram"
  DeleteRegKey SHCTX "Software\Clients\Mail\Aerogram"
  DeleteRegKey SHCTX "Software\Classes\Aerogram.mailto"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "app.aerogram.mail"
  ${endIf}
!macroend
