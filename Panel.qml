import QtQuick
import QtQuick.Controls
import Quickshell
import Quickshell.Io
import qs.Ui
import qs.Commons
import qs.Commons as Commons
import "Model.js" as Model

// VLAN manager: lists NetworkManager VLAN connections, lets you activate,
// deactivate, create, and delete them. The stock omarchy.network widget
// only exposes Wi-Fi + DNS, so this fills the gap for 802.1Q VLANs.
Panel {
  id: root
  moduleName: "io.github.omar-sv88.vlan-manager"
  ipcTarget: "io.github.omar-sv88.vlan-manager"

  // The bar sizes each widget slot from the root item's implicit size, which
  // Item never derives from children on its own -- every first-party
  // bar-widget Panel.qml forwards its bar button's size here for the same
  // reason. Without this the widget loads and functions but renders as a
  // zero-width slot, invisible on the bar.
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  readonly property color foreground: bar ? bar.foreground : Commons.Color.foreground
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family

  property var vlans: []
  property bool loading: false
  property string listError: ""
  // Kept apart from listError: the refresh after an action would erase it.
  property string actionError: ""
  property bool refreshQueued: false
  property bool listTruncated: false

  property var parentInterfaces: []

  property bool formOpen: false
  property string formName: ""
  property string formId: ""
  property string formParent: ""
  property string formIpMode: "auto"
  property string formAddress: ""
  property string formGateway: ""
  property bool formAutoconnect: false
  property string formError: ""
  property bool submitting: false

  property string busyUuid: ""
  property bool confirmDeleteOpen: false
  property string deleteUuid: ""
  property string deleteName: ""

  readonly property int activeCount: {
    var n = 0
    for (var i = 0; i < vlans.length; i++) if (Model.vlanIsActive(vlans[i])) n++
    return n
  }

  // True from the click on this screen, and on every screen while
  // NetworkManager reports a VLAN activating or deactivating.
  readonly property bool connecting: actionProc.running || vlans.some(Model.vlanIsPending)

  // Same pulse as the Pangolin widget. It sits on the root so it multiplies the
  // button's dimmed opacity instead of overwriting it.
  property real pulse: 1
  opacity: pulse

  SequentialAnimation on pulse {
    running: root.connecting && Style.duration(600) > 0
    loops: Animation.Infinite
    onRunningChanged: if (!running) root.pulse = 1
    NumberAnimation { to: 0.3; duration: Style.duration(600); easing.type: Easing.InOutSine }
    NumberAnimation { to: 1.0; duration: Style.duration(600); easing.type: Easing.InOutSine }
  }

  function refresh() {
    // A change that lands mid-listing would otherwise be lost.
    if (listProc.running) { refreshQueued = true; return }
    loading = true
    listProc.running = true
  }

  function refreshInterfaces() {
    if (ifaceProc.running) return
    ifaceProc.running = true
  }

  function openForm() {
    formName = ""
    formId = ""
    formParent = parentInterfaces.length > 0 ? parentInterfaces[0] : ""
    formIpMode = "auto"
    formAddress = ""
    formGateway = ""
    formAutoconnect = false
    formError = ""
    formOpen = true
    refreshInterfaces()
  }

  function closeForm() {
    formOpen = false
    formError = ""
  }

  function submitForm() {
    if (submitting) return
    formError = ""

    if (formParent === "") { formError = "Choose a parent interface"; return }
    if (!Model.isValidVlanId(formId)) { formError = "VLAN ID must be a number between 1 and 4094"; return }
    if (formIpMode === "manual" && !Model.isValidCidr(formAddress)) { formError = "Address must look like 10.0.20.5/24"; return }
    if (formIpMode === "manual" && formGateway.trim() !== "" && !Model.isValidIpv4(formGateway)) { formError = "Gateway must be a plain IPv4 address"; return }

    var id = parseInt(formId, 10)
    var ifname = Model.ifnameForId(id)
    var name = formName.trim() !== "" ? formName.trim() : ("VLAN " + id)

    var args = Model.buildAddArgs({
      name: name,
      parent: formParent,
      id: id,
      ifname: ifname,
      autoconnect: formAutoconnect,
      ipMode: formIpMode,
      address: formAddress.trim(),
      gateway: formGateway.trim()
    })

    submitting = true
    addProc.command = Model.actionCommand(args)
    addProc.running = true
  }

  function toggleVlan(vlan) {
    if (busyUuid !== "" || !vlan) return
    busyUuid = vlan.uuid
    actionError = ""
    actionProc.command = Model.actionCommand(["connection", Model.vlanIsActive(vlan) ? "down" : "up", "uuid", vlan.uuid])
    actionProc.running = true
  }

  function requestDelete(vlan) {
    deleteUuid = vlan.uuid
    deleteName = vlan.name
    confirmDeleteOpen = true
  }

  function cancelDelete() {
    confirmDeleteOpen = false
    deleteUuid = ""
  }

  function confirmDeleteNow() {
    if (busyUuid !== "" || deleteUuid === "") return
    confirmDeleteOpen = false
    busyUuid = deleteUuid
    actionError = ""
    deleteProc.command = Model.actionCommand(["connection", "delete", "uuid", deleteUuid])
    deleteProc.running = true
  }

  onOpenedChanged: if (opened) { refresh(); refreshInterfaces() }

  Process {
    id: listProc
    command: Model.listCommand()
    stdout: StdioCollector {
      id: listOutput
      waitForEnd: true
    }
    onExited: function(exitCode) {
      var result = Model.listResult(listOutput.text, exitCode)
      root.loading = false
      root.listError = result.error
      if (!result.error) {
        root.vlans = result.rows
        root.listTruncated = result.truncated
      }
      if (root.refreshQueued) {
        root.refreshQueued = false
        Qt.callLater(root.refresh)
      }
    }
  }

  // The bar builds one instance of this widget per screen, each with its own
  // state. Every instance follows NetworkManager's event stream so they all
  // agree, whether the change came from another screen, a terminal or a cable.
  Component.onCompleted: refresh()

  Process {
    id: monitorProc
    command: Model.monitorCommand()
    running: true
    stdout: SplitParser {
      onRead: if (!monitorDebounce.running) monitorDebounce.start()
    }
    onExited: monitorRestart.start()
  }

  // One connection change prints several lines; list once per burst.
  Timer {
    id: monitorDebounce
    interval: 300
    onTriggered: root.refresh()
  }

  Timer {
    id: monitorRestart
    interval: 5000
    onTriggered: monitorProc.running = true
  }

  Process {
    id: ifaceProc
    command: Model.interfacesCommand()
    stdout: StdioCollector {
      id: ifaceOutput
      waitForEnd: true
    }
    // A failed or cut-off reading keeps the interfaces already known.
    onExited: function(exitCode) {
      if (exitCode !== 0) return
      root.parentInterfaces = Model.parseParentInterfaces(ifaceOutput.text)
      if (root.formParent === "" && root.parentInterfaces.length > 0)
        root.formParent = root.parentInterfaces[0]
    }
  }

  Process {
    id: addProc
    property string lastError: ""
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: addProc.lastError = text
    }
    onExited: function(exitCode) {
      root.submitting = false
      if (exitCode === 0) {
        root.closeForm()
        root.refresh()
      } else {
        root.formError = Model.actionError(addProc.lastError, exitCode, "Could not create the VLAN")
      }
    }
  }

  Process {
    id: actionProc
    property string lastError: ""
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: actionProc.lastError = text
    }
    onExited: function(exitCode) {
      root.busyUuid = ""
      root.actionError = Model.actionError(actionProc.lastError, exitCode, "Action failed")
      root.refresh()
    }
  }

  Process {
    id: deleteProc
    property string lastError: ""
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: deleteProc.lastError = text
    }
    onExited: function(exitCode) {
      root.busyUuid = ""
      root.deleteUuid = ""
      root.actionError = Model.actionError(deleteProc.lastError, exitCode, "Could not delete the VLAN")
      root.refresh()
    }
  }

  // Active connection states (DHCP lease coming in, a cable pulled) drift
  // outside anything this panel initiates, so poll gently while it's open.
  Timer {
    interval: 15000
    running: root.opened
    repeat: true
    onTriggered: root.refresh()
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: "󰌗"
    dimmed: root.activeCount === 0
    tooltipText: "VLANs"
    onPressed: function(b) { root.toggle() }
  }

  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    focusTarget: keyCatcher
    contentWidth: panel.fittedContentWidth(Style.space(360))
    contentHeight: panel.fittedContentHeight(panelColumn.implicitHeight, Style.space(560))

    PanelKeyCatcher {
      id: keyCatcher
      anchors.fill: parent
      blocked: root.confirmDeleteOpen
      onCloseRequested: {
        if (root.formOpen) { root.closeForm(); return }
        root.close()
      }

      ScrollView {
        id: scrollArea
        anchors.fill: parent
        clip: true
        ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
        ScrollBar.vertical.policy: panelColumn.implicitHeight > height ? ScrollBar.AsNeeded : ScrollBar.AlwaysOff
        Binding {
          target: scrollArea.contentItem
          property: "interactive"
          value: panelColumn.implicitHeight > scrollArea.height
        }

        Column {
          id: panelColumn
          width: scrollArea.availableWidth
          spacing: Style.space(14)

          // ---------- Hero ----------
          Item {
            width: parent.width
            implicitHeight: Math.max(heroIcon.implicitHeight, heroLabels.implicitHeight, heroActions.implicitHeight)

            Text {
              id: heroIcon
              text: "󰌗"
              color: root.foreground
              font.family: root.fontFamily
              font.pixelSize: Style.font.display
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
            }

            Column {
              id: heroLabels
              anchors.left: heroIcon.right
              anchors.leftMargin: Style.space(14)
              anchors.right: heroActions.left
              anchors.rightMargin: Style.space(10)
              anchors.verticalCenter: parent.verticalCenter
              spacing: Style.space(2)

              Text {
                text: "VLANs"
                color: root.foreground
                font.family: root.fontFamily
                font.pixelSize: Style.font.title
                font.bold: true
                width: parent.width
                elide: Text.ElideRight
              }

              Text {
                text: root.vlans.length === 0
                  ? "No VLAN connections"
                  : (root.activeCount + " of " + root.vlans.length + " active")
                color: Qt.darker(root.foreground, 1.4)
                font.family: root.fontFamily
                font.pixelSize: Style.font.caption
                font.bold: true
                width: parent.width
                elide: Text.ElideRight
              }
            }

            Row {
              id: heroActions
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              spacing: Style.space(6)

              Button {
                text: "Refresh"
                bordered: true
                fontSize: Style.font.caption
                horizontalPadding: Style.spacing.sm
                verticalPadding: Style.spacing.xs
                foreground: root.foreground
                accent: Commons.Color.accent
                onClicked: root.refresh()
              }

              Button {
                text: root.formOpen ? "Cancel" : "New VLAN"
                bordered: true
                fontSize: Style.font.caption
                horizontalPadding: Style.spacing.sm
                verticalPadding: Style.spacing.xs
                foreground: root.foreground
                accent: Commons.Color.accent
                onClicked: root.formOpen ? root.closeForm() : root.openForm()
              }
            }
          }

          PanelSeparator { foreground: root.foreground }

          // ---------- Create form ----------
          // Wrapped in a Loader so every open builds fresh field instances --
          // QQC controls sever their value/text binding to the form
          // properties the moment a user edits them, so reusing one set of
          // instances across opens would leak the previous VLAN's input.
          Loader {
            width: parent.width
            active: root.formOpen
            visible: active
            sourceComponent: formComponent
          }

          Component {
            id: formComponent

            Column {
              width: parent.width
              spacing: Style.space(10)

              PanelSectionHeader { text: "NEW VLAN"; foreground: root.foreground }

              Dropdown {
                width: parent.width
                label: "Parent interface"
                showLabel: true
                value: root.formParent
                options: root.parentInterfaces
                foreground: root.foreground
                accent: Commons.Color.accent
                onChanged: function(v) { root.formParent = v }
              }

              Text {
                visible: root.parentInterfaces.length === 0
                text: "No Ethernet or Wi-Fi devices found"
                color: Commons.Color.urgent
                font.family: root.fontFamily
                font.pixelSize: Style.font.bodySmall
                width: parent.width
                wrapMode: Text.WordWrap
              }

              NumberField {
                label: "VLAN ID (1-4094)"
                value: 0
                from: 0
                to: 4094
                foreground: root.foreground
                accent: Commons.Color.accent
                onModified: function(v) { root.formId = v > 0 ? String(v) : "" }
              }

              TextField {
                width: parent.width
                placeholderText: "Name (optional, defaults to \"VLAN <id>\")"
                text: root.formName
                foreground: root.foreground
                accent: Commons.Color.accent
                onTextChanged: root.formName = text
              }

              Dropdown {
                width: parent.width
                label: "IP configuration"
                showLabel: true
                value: root.formIpMode
                options: [
                  { value: "auto", label: "Automatic (DHCP)" },
                  { value: "manual", label: "Manual" }
                ]
                foreground: root.foreground
                accent: Commons.Color.accent
                onChanged: function(v) { root.formIpMode = v }
              }

              TextField {
                visible: root.formIpMode === "manual"
                width: parent.width
                placeholderText: "Address, e.g. 10.0.20.5/24"
                text: root.formAddress
                foreground: root.foreground
                accent: Commons.Color.accent
                onTextChanged: root.formAddress = text
              }

              TextField {
                visible: root.formIpMode === "manual"
                width: parent.width
                placeholderText: "Gateway (optional)"
                text: root.formGateway
                foreground: root.foreground
                accent: Commons.Color.accent
                onTextChanged: root.formGateway = text
              }

              Toggle {
                width: parent.width
                label: "Connect automatically"
                checked: root.formAutoconnect
                foreground: root.foreground
                accent: Commons.Color.accent
                onClicked: root.formAutoconnect = !root.formAutoconnect
              }

              Text {
                visible: root.formError !== ""
                text: root.formError
                textFormat: Text.PlainText
                color: Commons.Color.urgent
                font.family: root.fontFamily
                font.pixelSize: Style.font.bodySmall
                wrapMode: Text.WordWrap
                width: parent.width
              }

              Button {
                width: parent.width
                text: root.submitting ? "Creating…" : "Create VLAN"
                bordered: true
                enabled: !root.submitting
                foreground: root.foreground
                accent: Commons.Color.accent
                onClicked: root.submitForm()
              }

              PanelSeparator { foreground: root.foreground }
            }
          }

          // ---------- Error banner ----------
          Text {
            visible: text !== ""
            text: root.actionError || root.listError
            textFormat: Text.PlainText
            color: Commons.Color.urgent
            font.family: root.fontFamily
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
            width: parent.width
          }

          // ---------- Empty state ----------
          Text {
            visible: !root.loading && root.vlans.length === 0 && root.listError === ""
            text: "No VLAN connections yet. Use New VLAN to create one."
            color: Qt.darker(root.foreground, 1.4)
            font.family: root.fontFamily
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
            width: parent.width
          }

          Text {
            visible: root.listTruncated
            text: "Showing only " + Model.maxVlans + " VLAN connections. Use nmcli to manage the rest."
            textFormat: Text.PlainText
            color: Qt.darker(root.foreground, 1.4)
            font.family: root.fontFamily
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
            width: parent.width
          }

          // ---------- VLAN rows ----------
          Repeater {
            model: root.vlans

            VlanRow {
              required property var modelData
              width: panelColumn.width
              vlan: modelData
              foreground: root.foreground
              fontFamily: root.fontFamily
              busy: root.busyUuid === modelData.uuid
              onToggleRequested: root.toggleVlan(modelData)
              onDeleteRequested: root.requestDelete(modelData)
            }
          }
        }
      }
    }

    ConfirmDialog {
      anchors.fill: parent
      z: 10
      opened: root.confirmDeleteOpen
      // ConfirmDialog is a shared component whose Text sink has no
      // textFormat override, so escape the (locally user-controlled)
      // connection name instead of relying on PlainText here.
      message: "Delete VLAN connection \"" + Model.escapeText(root.deleteName) + "\"? This removes the saved profile, not the physical link."
      confirmText: "Delete"
      background: Commons.Color.popups.background
      foreground: root.foreground
      onCanceled: root.cancelDelete()
      onConfirmed: root.confirmDeleteNow()
    }
  }

  component VlanRow: BorderSurface {
    id: row

    required property var vlan
    property color foreground: Commons.Color.foreground
    property string fontFamily: Style.font.family
    property bool busy: false

    signal toggleRequested()
    signal deleteRequested()

    readonly property bool active: Model.vlanIsActive(vlan)
    readonly property bool pending: Model.vlanIsPending(vlan)

    width: parent ? parent.width : implicitWidth
    implicitHeight: inner.implicitHeight + Style.space(16)
    radius: Style.cornerRadius
    color: rowHover.hovered ? Style.hoverFillFor(row.foreground, Commons.Color.accent) : "transparent"
    borderSpec: Border.controlSpec(rowHover.hovered ? "hover-cursor" : "normal", row.foreground, Commons.Color.accent)

    HoverHandler { id: rowHover }

    Row {
      id: inner
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      anchors.margins: Style.space(10)
      spacing: Style.space(10)

      Column {
        width: parent.width - actions.width - parent.spacing
        anchors.verticalCenter: parent.verticalCenter
        spacing: Style.space(2)

        Text {
          text: row.vlan.name
          textFormat: Text.PlainText
          color: row.foreground
          font.family: row.fontFamily
          font.pixelSize: Style.font.body
          font.bold: true
          elide: Text.ElideRight
          width: parent.width
        }

        Text {
          text: Model.vlanSubtitle(row.vlan)
          textFormat: Text.PlainText
          color: Qt.darker(row.foreground, 1.4)
          font.family: row.fontFamily
          font.pixelSize: Style.font.caption
          elide: Text.ElideRight
          width: parent.width
        }
      }

      Row {
        id: actions
        anchors.verticalCenter: parent.verticalCenter
        spacing: Style.space(8)

        Text {
          anchors.verticalCenter: parent.verticalCenter
          visible: row.busy || row.pending
          text: Model.vlanStatusLabel(row.vlan)
          color: Qt.darker(row.foreground, 1.5)
          font.family: row.fontFamily
          font.pixelSize: Style.font.caption
          font.bold: true
        }

        ToggleSwitch {
          anchors.verticalCenter: parent.verticalCenter
          checked: row.active
          busy: row.busy || row.pending
          foreground: row.foreground
          accent: Commons.Color.accent
          onToggled: row.toggleRequested()
        }

        PanelActionButton {
          anchors.verticalCenter: parent.verticalCenter
          iconText: "×"
          tooltipText: "Delete"
          enabled: !row.busy && !row.pending
          foreground: row.foreground
          hoverColor: Commons.Color.urgent
          onClicked: row.deleteRequested()
        }
      }
    }
  }
}
