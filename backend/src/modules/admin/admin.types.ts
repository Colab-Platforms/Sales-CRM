export interface CreateManagerBody {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface UpdateManagerBody {
  username?: string;
  name?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
}

export interface CreateSalespersonBody {
  name: string;
  username: string;
  password: string;
  phone: string;
  reportingManagerId: string;
}

export interface UpdateSalespersonBody {
  username?: string;
  name?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
  reportingManagerId?: string;
}

export interface ResetPasswordBody {
  password: string;
}

export interface CreateHrBody {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface CreateAdminBody {
  name: string;
  username: string;
  email: string;
  password: string;
  phone: string;
}

/** Edit an Admin account: profile and status only. The password has its own endpoint and the role can never be changed here. */
export interface UpdateAdminBody {
  name?: string;
  username?: string;
  email?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
}

export interface CreateRecruiterBody {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface UpdateRecruiterBody {
  username?: string;
  name?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
}

export interface CreateGroupBody {
  name: string;
  description?: string;
  managerId: string;
}

export interface UpdateGroupBody {
  name?: string;
  description?: string;
  status?: "ACTIVE" | "INACTIVE";
  managerId?: string;
}

export interface AddSalespersonBody {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface AddExistingMemberBody {
  userId: string;
}
