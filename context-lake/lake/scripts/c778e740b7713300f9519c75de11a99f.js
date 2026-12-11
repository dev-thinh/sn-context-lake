(function executeRule(current, previous /*null when async*/) {
	
	var ON_HOLD_REASON_AWAITING_CALLER = 1;

	if (current.incident_state == IncidentState.CLOSED || current.incident_state == IncidentState.CANCELED)
		return;

	if (current.parent_incident.incident_state == IncidentState.CLOSED || current.parent_incident.incident_state == IncidentState.CANCELED)
		return;
	
	var lastReopenedBy = gs.getUser().getUserByID(current.parent_incident.reopened_by);
	if (!lastReopenedBy.hasRole("itil,sn_incident_write"))
		if (current.incident_state == IncidentState.RESOLVED)
			return;

	if (current.incident_state != IncidentState.RESOLVED && current.parent_incident.incident_state == IncidentState.RESOLVED) {
		var msg = "";
				
		if (current.isValidField("close_notes") && current.close_notes.nil()) {
			msg = gs.getMessage('{0} copied from Parent Incident', current.close_notes.getLabel());
			if (current.parent_incident.close_notes.toString().indexOf(msg) == 0)
				current.close_notes = current.parent_incident.close_notes;
			else
				current.close_notes = msg + ": " + current.parent_incident.close_notes;
		}
		if(current.isValidField("close_code"))
			current.close_code = current.parent_incident.close_code;

		msg = gs.getMessage("Resolved based on resolution of Parent Incident.");
		if (current.parent_incident.comments.toString().indexOf(msg) == 0)
			current.comments = current.parent_incident.comments;
		else
			current.comments = msg + " " + current.parent_incident.comments;
	}
	else {
		if (!pm.isActive("com.snc.best_practice.incident.kingston"))
			return;
		
		if ( current.parent_incident.incident_state == IncidentState.ON_HOLD && current.parent_incident.hold_reason == ON_HOLD_REASON_AWAITING_CALLER)
			return;
	}

	current.incident_state = current.parent_incident.incident_state;
	current.state = current.parent_incident.state;
	current.hold_reason = current.parent_incident.hold_reason;

})(current, previous);