(function executeRule(current, previous) {
    if (gs.isInteractive() && !new global.IncidentUtils().canCloseIncident(previous)) {
        gs.addErrorMessage(gs.getMessage("You do not have access to close the incident"));
        current.setAbortAction(true);
    }
})(current, previous);